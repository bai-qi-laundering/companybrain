"""Tap-to-enlarge on the tablet page (最近拍照 thumbnails open a fullscreen viewer).

Static checks on tablet.html, an HTTP check that full photos and thumbnails are
served, and an optional headless-Chrome interaction test (skipped when
Playwright / Chrome are not available). Runs without the camera.
"""
import http.client
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
TMP = tempfile.mkdtemp(prefix='garment-zoom-')
os.environ.setdefault('PHOTO_DIR', TMP)
os.environ.setdefault('STAGE_FILE', str(Path(TMP) / 'stage.json'))
os.environ.setdefault('RECENT_FILE', str(Path(TMP) / 'recent.json'))

if 'capture_line' not in sys.modules:
    try:
        import cv2  # noqa: F401
        import numpy  # noqa: F401
    except ImportError:
        cv2_mod = mock.MagicMock()
        cv2_mod.error = type('cv2_error', (Exception,), {})
        sys.modules['cv2'] = cv2_mod
        sys.modules.setdefault('numpy', mock.MagicMock())
    sys.modules.setdefault('onvif', mock.MagicMock())

sys.path.insert(0, str(HERE))
import capture_line as cl  # noqa: E402

HTML = (HERE / 'tablet.html').read_text(encoding='utf-8')


class ZoomMarkupTests(unittest.TestCase):
    def test_overlay_markup_and_chinese_text(self):
        for needle in ('id="viewer"', 'id="viewer-img"', 'id="viewer-close"', '✕', '點一下畫面即可關閉'):
            self.assertIn(needle, HTML)

    def test_thumbnails_carry_thumb_and_full_names(self):
        self.assertIn('data-thumb="\'+escapeHtml(thumbName)+\'"', HTML)
        self.assertIn('data-full="\'+escapeHtml(fullName)+\'"', HTML)
        self.assertIn("const fullName = item.photo || '';", HTML)

    def test_open_shows_thumb_then_full_and_quiet_on_error(self):
        self.assertIn('function openViewer(', HTML)
        self.assertIn('loader.onerror = () => {};', HTML)
        self.assertIn("apiUrl('photos/' + encodeURIComponent(fullName))", HTML)

    def test_auto_close_on_new_capture_and_idle(self):
        flash = HTML[HTML.index('function flash(item) {'):]
        flash = flash[:flash.index('\n    }')]
        self.assertIn('closeViewer();', flash)
        self.assertIn('const VIEWER_IDLE_MS = 15000;', HTML)

    def test_existing_behaviour_hooks_still_present(self):
        for needle in ('function beep()', 'function keepAwake()', "btn.dataset.stage", "apiUrl('api/events')",
                       'rel="manifest"', 'function tabletNeedsSlash'):
            self.assertIn(needle, HTML)

    def test_viewport_still_allows_zoom(self):
        self.assertNotIn('user-scalable=no', HTML)
        self.assertNotIn('maximum-scale=1', HTML)


def _jpeg(path, w, h, color):
    import numpy as np
    import cv2
    img = np.zeros((h, w, 3), dtype=np.uint8)
    img[:] = color
    cv2.imwrite(str(path), img)


class ZoomHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = cl.ThreadingHTTPServer(('127.0.0.1', 0), cl.TabletHandler)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def get(self, path):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn.request('GET', path)
        res = conn.getresponse()
        body = res.read()
        conn.close()
        return res.status, body

    def test_page_contains_viewer(self):
        status, body = self.get('/')
        self.assertEqual(status, 200)
        self.assertIn(b'id="viewer"', body)

    def test_missing_full_photo_is_404_json(self):
        status, _ = self.get('/photos/does-not-exist.jpg')
        self.assertEqual(status, 404)


NODE_SCRIPT = r"""
const { chromium } = require(process.argv[2]);
const base = process.argv[3];
const fullDelayMs = Number(process.argv[4] || 0);
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ['--no-sandbox'] });
  const out = {};
  const errors = [];
  async function run(viewport, touch) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    if (fullDelayMs) {
      await page.route('**/photos/*.jpg', async route => {
        const u = route.request().url();
        if (!u.includes('.thumb.')) await new Promise(r => setTimeout(r, fullDelayMs));
        route.continue();
      });
    }
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForSelector('#recent img[data-thumb]');
    return { ctx, page };
  }
  const tap = async (page, sel, touch) => touch ? page.tap(sel) : page.click(sel);
  const shown = page => page.evaluate(() => document.getElementById('viewer').classList.contains('show'));
  const src = page => page.evaluate(() => document.getElementById('viewer-img').getAttribute('src') || '');

  for (const [name, vp, touch] of [['ipad', { width: 820, height: 1180 }, true], ['iphone', { width: 390, height: 844 }, true], ['desktop', { width: 1280, height: 800 }, false]]) {
    const { ctx, page } = await run(vp, touch);
    const r = {};
    r.closedInitially = !(await shown(page));
    const thumbAttr = await page.getAttribute('#recent img[data-thumb]', 'data-thumb');
    const fullAttr = await page.getAttribute('#recent img[data-thumb]', 'data-full');
    r.attrs = { thumbAttr, fullAttr };
    await tap(page, '#recent img[data-thumb]', touch);
    r.opened = await shown(page);
    r.initialSrc = await src(page);
    await page.waitForTimeout(1500);
    r.afterLoadSrc = await src(page);
    await page.waitForTimeout(400);
    // tap the image itself closes
    await tap(page, '#viewer-img', touch);
    r.closedByImageTap = !(await shown(page));
    await tap(page, '#recent img[data-thumb]', touch);
    await page.waitForTimeout(450);
    await tap(page, '#viewer-close', touch);
    r.closedByX = !(await shown(page));
    // missing full photo: second item has no full file
    const missing = await page.$('#recent img[data-full="zoom-missing.jpg"]');
    if (missing) {
      await tap(page, '#recent img[data-full="zoom-missing.jpg"]', touch);
      await page.waitForTimeout(1200);
      r.missingKeepsThumb = (await shown(page)) && (await src(page)).includes('.thumb.');
      await page.waitForTimeout(450);
      await tap(page, '#viewer-scroll', touch).catch(() => {});
      await page.mouse.click(5, vp.height - 5);
      r.closedByBackgroundTap = !(await shown(page));
    }
    out[name] = r;
    await ctx.close();
  }

  // idle auto close (15 s)
  {
    const { ctx, page } = await run({ width: 820, height: 1180 }, true);
    await page.tap('#recent img[data-thumb]');
    await page.waitForTimeout(13000);
    out.idleOpenAt13s = await shown(page);
    await page.waitForTimeout(3500);
    out.idleClosedAt16s = !(await shown(page));
    await ctx.close();
  }

  // new capture closes the overlay and shows the flash banner
  {
    const { ctx, page } = await run({ width: 820, height: 1180 }, true);
    await page.tap('#recent img[data-thumb]');
    out.beforeCaptureOpen = await shown(page);
    const res = await fetch(base + '__test/capture', { method: 'POST' });
    out.captureStatus = res.status;
    await page.waitForTimeout(1500);
    out.afterCaptureOpen = await shown(page);
    out.flashVisible = await page.evaluate(() => document.getElementById('banner').classList.contains('ok') || document.body.classList.contains('flash'));
    out.banner = await page.textContent('#banner');
    await ctx.close();
  }
  out.errors = errors;
  await browser.close();
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
"""


def _find_playwright():
    for cand in (os.environ.get('PLAYWRIGHT_MODULE'), str(HERE / 'node_modules' / 'playwright'),
                 '/tmp/hl_work/pw/node_modules/playwright'):
        if cand and Path(cand).exists():
            return cand
    return None


@unittest.skipUnless(shutil.which('node') and _find_playwright(), 'node/playwright not available')
class ZoomBrowserTests(unittest.TestCase):
    def test_browser_interactions(self):
        try:
            import cv2  # noqa: F401
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest('opencv/numpy needed to create test JPEGs')
        photos = cl.OUT
        _jpeg(photos / 'zoom-a.jpg', 1600, 1200, (40, 120, 200))
        _jpeg(photos / 'zoom-a.thumb.jpg', 320, 240, (40, 120, 200))
        _jpeg(photos / 'zoom-b.thumb.jpg', 320, 240, (200, 120, 40))  # full zoom-missing.jpg absent
        now = '2026-12-12T10:00:00+08:00'
        cl.record_capture({'at': now, 'label': 'B-HOTEL', 'stage': '洗後', 'photo': 'zoom-missing.jpg',
                           'thumb': 'zoom-b.thumb.jpg', 'status': 'queued'})
        cl.record_capture({'at': now, 'label': 'A-HOTEL', 'stage': '洗前', 'photo': 'zoom-a.jpg',
                           'thumb': 'zoom-a.thumb.jpg', 'status': 'stored'})

        class Handler(cl.TabletHandler):
            def do_POST(self):
                if self.path.endswith('/__test/capture'):
                    cl.record_capture({'at': now, 'label': 'NEW-HOTEL', 'stage': '洗前', 'photo': 'zoom-a.jpg',
                                       'thumb': 'zoom-a.thumb.jpg', 'status': 'queued'})
                    self._send(200, '{"ok":true}')
                    return
                return super().do_POST()

        server = cl.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        script = Path(TMP) / 'zoom_browser.js'
        script.write_text(NODE_SCRIPT, encoding='utf-8')
        try:
            proc = subprocess.run(['node', str(script), _find_playwright(), 'http://127.0.0.1:%d/' % port, '700'],
                                  capture_output=True, text=True, timeout=180)
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(out['errors'], [])
        for name in ('ipad', 'iphone', 'desktop'):
            r = out[name]
            self.assertTrue(r['closedInitially'], name)
            self.assertTrue(r['opened'], name)
            self.assertIn('.thumb.jpg', r['initialSrc'], name)
            self.assertTrue(r['afterLoadSrc'].endswith('/photos/zoom-a.jpg'), (name, r))
            self.assertTrue(r['closedByImageTap'], name)
            self.assertTrue(r['closedByX'], name)
            self.assertTrue(r.get('missingKeepsThumb'), (name, r))
            self.assertTrue(r.get('closedByBackgroundTap'), (name, r))
        self.assertTrue(out['idleOpenAt13s'])
        self.assertTrue(out['idleClosedAt16s'])
        self.assertTrue(out['beforeCaptureOpen'])
        self.assertEqual(out['captureStatus'], 200)
        self.assertFalse(out['afterCaptureOpen'])
        self.assertIn('已拍照', out['banner'])


if __name__ == '__main__':
    unittest.main()
