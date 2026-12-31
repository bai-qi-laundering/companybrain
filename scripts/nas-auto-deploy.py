#!/usr/bin/env python3
"""Fail-closed CompanyBrain pull deploy. Run on the NAS with docker access."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

REPO = "bai-qi-laundering/companybrain"
WORKFLOW = "companybrain-ci.yml"
ROOT = Path(__file__).resolve().parent.parent
STATE = ROOT / ".companybrain-deployed-sha"
FILES = ("backend/garment-notify.mjs", "backend/app.mjs", "backend/assistant.mjs", "backend/assistant-store.mjs",
         "backend/domain.mjs", "backend/gemini.mjs", "backend/line.mjs", "backend/camera-routing.mjs",
         "backend/organizations.mjs", "backend/security.mjs",
         "backend/server.mjs", "backend/store.mjs", "backend/tasks.mjs", "backend/directory-docs.mjs", "backend/directory-routes.mjs", "backend/directory-link.mjs",
         "backend/finance.mjs", "backend/finance-routes.mjs", "backend/finance-revenue.mjs", "backend/finance-import.mjs", "backend/finance-pay.mjs", "backend/finance-lines.mjs", "backend/finance-receipts.mjs", "backend/google-sa.mjs", "backend/finance-excel/sheet_text.py", "backend/finance-excel/pnl_import.py", "backend/finance-excel/lines_import.py", "backend/finance-excel/receipts_import.py", "scripts/finance-excel-receipts.mjs",
         "backend/inbox.mjs", "backend/inbox-routes.mjs", "backend/inbox-resign.mjs", "backend/directory-migrate.mjs", "backend/finance-excel/sheet_values.py",
         "backend/equipment-client.mjs", "backend/equipment-repairs.mjs", "backend/equipment-routes.mjs",
         "backend/hr-store.mjs", "backend/hr-routes.mjs", "backend/hr-salary-import.mjs",
         "backend/hr-ocr.mjs", "backend/hr-docs.mjs", "backend/hr-arrival.mjs", "backend/hr-crypto.mjs", "backend/hr-ids.mjs",
         "backend/hr-leave.mjs", "backend/hr-purge.mjs", "backend/hr-twid.mjs", "backend/hr-sheet-newcomers.mjs",
         "backend/hr-sheet-sync.mjs", "backend/hr-sheet-write.mjs", "backend/http-send.mjs", "backend/search.mjs",
         "backend/hr-excel/cli.py", "backend/hr-excel/leave_excel.py", "backend/hr-excel/recruitment_excel.py",
         "backend/quotations.mjs", "backend/quotation-routes.mjs", "backend/quotation-xlsx.mjs", "backend/billing-prices.mjs", "backend/price-sheet-mapping.mjs", "backend/price-sheet-mapping.json", "backend/price-sheet-sync.mjs", "scripts/import-quotations.mjs", "scripts/sync-price-sheet.mjs",
         "public/hr-app.js", "public/hr.css", "public/finance-app.js", "public/inbox-app.js", "public/repairs-app.js",
         "public/quotation-app.js", "public/quotation.css", "public/quotation-assets.js", "public/quotation-logo.jpg", "public/quotation-qr.png", "public/html2canvas.min.js", "public/jspdf.umd.min.js",
         "backend/package.json", "backend/package-lock.json",
         "backend/Dockerfile", "index.html")
OVERRIDE = ROOT / "compose.autodeploy.yaml"
OVERRIDE_TEXT = """services:
  app:
    environment:
      GARMENT_ADMIN_LINE_USER_IDS: ${GARMENT_ADMIN_LINE_USER_IDS:-}
      GARMENT_NOTIFY_TOKEN: ${GARMENT_NOTIFY_TOKEN:-}
      CAMERA_API_KEY: ${CAMERA_API_KEY:-}
      CAMERA_LINK_KEY: ${CAMERA_LINK_KEY:-}
      CAMERA_ADMIN_LINE_USER_IDS: ${CAMERA_ADMIN_LINE_USER_IDS:-}
      EQUIPMENT_API_URL: ${EQUIPMENT_API_URL:-}
      EQUIPMENT_API_KEY: ${EQUIPMENT_API_KEY:-}
"""

def deployed_marker(head):
    """Commit plus file list, so adding a file to FILES redeploys the same commit once."""
    return head + " " + hashlib.sha256("\n".join(FILES).encode()).hexdigest()[:12]

def api(url):
    req = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "User-Agent": "companybrain-nas-pull-deployer",
        "X-GitHub-Api-Version": "2022-11-28"})
    with urllib.request.urlopen(req, timeout=25) as response:
        return response.read()

def run(*args, check=True):
    return subprocess.run(args, cwd=ROOT, check=check, capture_output=True, text=True)

def compose(*args):
    files = ["-f", "compose.yaml", "-f", str(OVERRIDE)]
    docs = ROOT / "compose.directory-docs.yaml"
    if docs.is_file():
        files += ["-f", str(docs)]
    return run("docker", "compose", "-p", "companybrain",
               *files, "--env-file", "settings.env", *args)

def healthy():
    try:
        cid = compose("ps", "-q", "app").stdout.strip()
        if not cid:
            return False
        result = run("docker", "inspect", "-f",
                     "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", cid)
        return result.stdout.strip() == "healthy"
    except subprocess.CalledProcessError:
        return False

def wait_healthy(seconds=120):
    for _ in range(seconds // 5):
        if healthy():
            return True
        time.sleep(5)
    return False

def replace_file(source, destination):
    """Atomically replace via sibling rename, not writing root-owned inode."""
    destination = Path(destination)
    fd, temporary = tempfile.mkstemp(prefix=".companybrain-", dir=str(destination.parent))
    try:
        with os.fdopen(fd, "wb") as out, open(source, "rb") as inp:
            shutil.copyfileobj(inp, out)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(temporary, 0o644)
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

def main():
    if not (ROOT / "settings.env").is_file() or not (ROOT / "compose.yaml").is_file():
        raise RuntimeError("settings.env or compose.yaml missing; aborting")
    if not shutil.which("docker"):
        raise RuntimeError("Docker is missing")
    run("docker", "compose", "version")
    head = json.loads(api(f"https://api.github.com/repos/{REPO}/branches/main"))["commit"]["sha"]
    if not re.fullmatch(r"[0-9a-f]{40}", head):
        raise RuntimeError("Invalid commit SHA")
    runs = json.loads(api(
        f"https://api.github.com/repos/{REPO}/actions/workflows/{WORKFLOW}/runs"
        "?branch=main&event=push&per_page=30"))["workflow_runs"]
    approved = any(r.get("head_sha") == head and r.get("status") == "completed"
                   and r.get("conclusion") == "success" for r in runs)
    if not approved:
        print("Main HEAD has no successful CI run; no deployment")
        return
    if STATE.exists() and STATE.read_text().strip() == deployed_marker(head):
        print("Already deployed:", head[:12])
        return
    print("CI verified for", head[:12], "preparing rollback backup")
    archive = api(f"https://api.github.com/repos/{REPO}/tarball/{head}")
    with tempfile.TemporaryDirectory(prefix="companybrain-update-", dir=str(ROOT)) as temp:
        temp = Path(temp)
        staged = temp / "staged"
        staged.mkdir()
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tf:
            entries = {m.name.split("/", 1)[1]: m for m in tf.getmembers()
                       if "/" in m.name and m.isfile()}
            for name in FILES:
                item = entries.get(name)
                if not item or item.size > 2_000_000:
                    raise RuntimeError("Missing or oversized file in GitHub archive: " + name)
                target = staged / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(tf.extractfile(item).read())
        backup = temp / "backup"
        backup.mkdir()
        previous = {}
        for name in FILES:
            dest = ROOT / name
            if dest.is_symlink():
                raise RuntimeError("Refusing to overwrite symlink: " + name)
            previous[name] = dest.exists()
            if dest.exists():
                target = backup / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(dest, target)
        override_existed = OVERRIDE.exists()
        if override_existed:
            shutil.copy2(OVERRIDE, backup / "compose.autodeploy.yaml")
        # Do not touch settings.env, .env, compose.yaml, or PostgreSQL volumes.
        try:
            for name in FILES:
                dest = ROOT / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                replace_file(staged / name, dest)
            OVERRIDE.write_text(OVERRIDE_TEXT)
            compose("config", "-q")
            compose("up", "-d", "--build", "--no-deps", "app")
            if not wait_healthy():
                raise RuntimeError("New app did not become healthy")
            STATE.write_text(deployed_marker(head) + "\n")
            print("Deployment healthy:", head[:12])
        except Exception:
            print("Deploy failed; restoring application files", file=sys.stderr)
            restore_errors = []
            for name in FILES:
                dest = ROOT / name
                try:
                    if previous[name]:
                        replace_file(backup / name, dest)
                    elif dest.exists():
                        dest.unlink()
                except Exception as restore_err:
                    restore_errors.append(f"{name}: {restore_err}")
            if restore_errors:
                print("ROLLBACK FILE ERRORS:", "; ".join(restore_errors), file=sys.stderr)
            if override_existed:
                replace_file(backup / "compose.autodeploy.yaml", OVERRIDE)
            elif OVERRIDE.exists():
                OVERRIDE.unlink()
            try:
                if override_existed:
                    compose("up", "-d", "--build", "--no-deps", "app")
                else:
                    run("docker", "compose", "-p", "companybrain",
                        "--env-file", "settings.env", "up", "-d",
                        "--build", "--no-deps", "app")
            except Exception as err:
                print("ROLLBACK NEEDS MANUAL ATTENTION:", err, file=sys.stderr)
            raise

if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        print("CompanyBrain deployment aborted:", err, file=sys.stderr)
        sys.exit(1)
