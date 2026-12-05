import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

test('dialog CSS caps height with dvh, keeps the footer out of the scroller, and leaves PR 29 guards', async () => {
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  const css = await readFile(path.join(root, 'public/hr.css'), 'utf8');
  const js = await readFile(path.join(root, 'public/hr-app.js'), 'utf8');
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /max-height:calc\(100vh - 96px\)/);
  assert.match(html, /100dvh/);
  assert.match(html, /env\(safe-area-inset-top,0px\)/);
  assert.match(html, /env\(safe-area-inset-bottom,0px\)/);
  assert.match(html, /-webkit-overflow-scrolling:touch/);
  assert.match(html, /html\.dialog-scroll-lock/);
  assert.match(html, /position:static/);
  assert.match(css, /\.dlg-actions\{position:static/);
  assert.doesNotMatch(css, /position:\s*sticky/);
  assert.doesNotMatch(css, /margin-bottom:76px/);
  assert.match(html, /function syncBlocked/);
  assert.match(html, /button\.org\[data-org\]/);
  assert.match(js, /AbortError/);
  assert.match(js, /連線逾時，請再試一次。/);
  assert.match(js, /data-cancel/);
});

function startStatic() {
  const files = new Map([
    ['/', path.join(root, 'index.html')],
    ['/index.html', path.join(root, 'index.html')],
    ['/hr.css', path.join(root, 'public/hr.css')],
    ['/hr-app.js', path.join(root, 'public/hr-app.js')],
    ['/finance-app.js', path.join(root, 'public/finance-app.js')],
    ['/inbox-app.js', path.join(root, 'public/inbox-app.js')],
  ]);
  const types = {'.html': 'text/html;charset=utf-8', '.css': 'text/css;charset=utf-8', '.js': 'text/javascript;charset=utf-8'};
  const server = http.createServer(async (req, res) => {
    const name = new URL(req.url, 'http://127.0.0.1').pathname;
    const file = files.get(name);
    if (!file) { res.writeHead(404); res.end('missing'); return; }
    const data = await readFile(file);
    res.writeHead(200, {'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store'});
    res.end(data);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({server, url: 'http://127.0.0.1:' + server.address().port});
  }));
}

function inViewport(box, vp, label) {
  assert.ok(box, label + ' has no box');
  assert.ok(box.width > 2 && box.height > 2, label + ' is not visible ' + JSON.stringify(box));
  assert.ok(box.y >= -1, label + ' starts above the viewport ' + box.y);
  assert.ok(box.x >= -1, label + ' starts left of the viewport ' + box.x);
  assert.ok(box.y + box.height <= vp.height + 1, label + ' extends below the viewport ' + (box.y + box.height) + ' > ' + vp.height);
  assert.ok(box.x + box.width <= vp.width + 1, label + ' extends past the right edge');
}

test('WebKit iPhone profile shows the 轉員工 dialog and its confirm button', async (t) => {
  let pw;
  try {
    pw = await import(pathToFileURL('/tmp/pw-webkit/node_modules/playwright/index.js').href);
  } catch (e) {
    t.skip('Playwright is not installed: ' + e.message);
    return;
  }
  const webkit = pw.webkit || pw.default?.webkit;
  const devices = pw.devices || pw.default?.devices;
  if (!webkit || !devices?.['iPhone 13']) {
    t.skip('Playwright webkit or iPhone 13 profile missing');
    return;
  }
  let browser;
  try {
    browser = await webkit.launch();
  } catch (e) {
    t.skip('WebKit failed to launch: ' + e.message);
    return;
  }
  const ctx = await startStatic();
  const apiHits = [];
  try {
    const profile = (device, extra = {}) => {
      const {defaultBrowserType, ...rest} = device;
      return {...rest, ...extra};
    };
    const profiles = [
      ['iPhone 13 small viewport (URL bar)', profile(devices['iPhone 13'], {viewport: {width: 390, height: 664}})],
      ['iPhone 14', profile(devices['iPhone 14'])],
      ['desktop', {viewport: {width: 1280, height: 800}}],
    ];
    for (const [label, options] of profiles) {
      const context = await browser.newContext(options);
      const page = await context.newPage();
      await page.route('**/api/**', (route) => {
        apiHits.push(route.request().url());
        return route.fulfill({status: 500, contentType: 'application/json', body: '{"error":"mocked"}'});
      });
      const vp = page.viewportSize();
      try {
        await page.goto(ctx.url + '/', {waitUntil: 'domcontentloaded'});
        await page.locator('nav button[data-view="recruitment"]').click();
        await page.getByText('許雅琪', {exact: true}).click();
        const convert = page.locator('[data-act="convert"]');
        await convert.waitFor();
        await page.evaluate(() => {
          document.querySelector('#hr-root').style.paddingBottom = '900px';
          const el = document.querySelector('[data-act="convert"]');
          const y = el.getBoundingClientRect().top + window.scrollY - 40;
          window.scrollTo(0, Math.max(0, y));
        });
        const scrollBefore = await page.evaluate(() => window.scrollY);
        await convert.click();
        const dialog = page.locator('dialog.hr-dlg');
        await dialog.waitFor();
        const title = dialog.locator('h2');
        await title.waitFor();
        assert.equal(await title.innerText(), '報到並轉為員工', label);
        inViewport(await dialog.boundingBox(), vp, label + ' dialog');
        inViewport(await title.boundingBox(), vp, label + ' title');
        const confirm = dialog.getByRole('button', {name: '確定'});
        const cancel = dialog.getByRole('button', {name: '取消'});
        inViewport(await confirm.boundingBox(), vp, label + ' confirm');
        inViewport(await cancel.boundingBox(), vp, label + ' cancel');
        const hit = await page.evaluate(() => {
          const btn = document.querySelector('dialog.hr-dlg [type="submit"]');
          const r = btn.getBoundingClientRect();
          const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {ok: !!(el && (el === btn || btn.contains(el))), text: el ? el.textContent : ''};
        });
        assert.equal(hit.ok, true, label + ' confirm is not the topmost element: ' + hit.text);
        await confirm.click({trial: true});
        const style = await page.evaluate(() => {
          const d = document.querySelector('dialog.hr-dlg');
          const s = getComputedStyle(d);
          const fields = getComputedStyle(d.querySelector('.dlg-fields'));
          const actions = getComputedStyle(d.querySelector('.dlg-actions'));
          return {
            position: s.position,
            overflowY: s.overflowY,
            maxHeight: parseFloat(s.maxHeight),
            top: parseFloat(s.top),
            fieldsOverflow: fields.overflowY,
            actionsPosition: actions.position,
            locked: document.documentElement.classList.contains('dialog-scroll-lock'),
            bodyPosition: document.body.style.position,
          };
        });
        assert.equal(style.position, 'fixed', label);
        assert.equal(style.overflowY, 'hidden', label);
        assert.equal(style.fieldsOverflow, 'auto', label);
        assert.equal(style.actionsPosition, 'static', label);
        assert.ok(style.maxHeight < vp.height - 8, label + ' max-height ' + style.maxHeight + ' vs ' + vp.height);
        assert.ok(style.top >= 0 && style.top < vp.height / 2, label + ' top ' + style.top);
        assert.equal(style.locked, true, label);
        assert.equal(style.bodyPosition, 'fixed', label);
        if (label.includes('small')) assert.ok(scrollBefore > 80, label + ' page was not scrolled before open ' + scrollBefore);
        if (scrollBefore > 0) {
          const top = await page.evaluate(() => document.body.style.top);
          assert.match(top, /^-\d+px$/, label + ' did not capture the scroll offset ' + top);
        }

        await dialog.locator('select[name="department"]').selectOption('');
        await confirm.click();
        const err = dialog.locator('.hr-form-error');
        await err.waitFor();
        assert.match(await err.innerText(), /請選擇部門/);
        assert.equal(await err.isVisible(), true);
        inViewport(await err.boundingBox(), vp, label + ' error');
        inViewport(await confirm.boundingBox(), vp, label + ' confirm after error');
        inViewport(await cancel.boundingBox(), vp, label + ' cancel after error');
        inViewport(await title.boundingBox(), vp, label + ' title after error');
        assert.equal(await confirm.isEnabled(), true, label + ' confirm stayed disabled after the error');
        assert.equal(await cancel.isEnabled(), true);
        assert.equal(await dialog.evaluate((el) => el.open), true, label + ' error closed the dialog');
        await cancel.click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        const unlocked = await page.evaluate(() => ({
          pos: document.body.style.position,
          locked: document.documentElement.classList.contains('dialog-scroll-lock'),
          open: document.querySelectorAll('dialog[open]').length,
        }));
        assert.equal(unlocked.pos, '', label + ' body stayed fixed');
        assert.equal(unlocked.locked, false, label);
        assert.equal(unlocked.open, 0, label);

        await page.evaluate(() => openOrg());
        const org = page.locator('#org-dialog');
        await org.waitFor();
        inViewport(await org.boundingBox(), vp, label + ' org dialog');
        inViewport(await org.locator('.dialog-head').boundingBox(), vp, label + ' org head');
        const orgFit = await org.evaluate((el) => ({
          height: el.getBoundingClientRect().height,
          maxHeight: parseFloat(getComputedStyle(el).maxHeight),
        }));
        assert.ok(orgFit.height <= vp.height + 1, label + ' org dialog height ' + orgFit.height);
        assert.ok(orgFit.maxHeight < vp.height, label + ' org max-height ' + orgFit.maxHeight);
        await page.locator('#close-org').click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));

        await page.evaluate(() => openTask());
        const task = page.locator('#task-dialog');
        await task.waitFor();
        inViewport(await task.boundingBox(), vp, label + ' task dialog');
        const save = task.getByRole('button', {name: '儲存待辦'});
        inViewport(await save.boundingBox(), vp, label + ' task save');
        await save.click({trial: true});
        await page.locator('#close-task').click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
        assert.equal(await page.evaluate(() => document.body.style.position), '', label + ' task dialog left the page locked');
      } catch (err) {
        const shot = '/tmp/hr-dialog-' + label.replace(/\W+/g, '-').toLowerCase() + '.png';
        await page.screenshot({path: shot, fullPage: true}).catch(() => {});
        err.message += ' [' + label + ' screenshot ' + shot + ']';
        throw err;
      } finally {
        await context.close();
      }
    }
    assert.deepEqual(apiHits, [], 'dialog check called a real API');
  } finally {
    await browser.close();
    await new Promise((r) => ctx.server.close(r));
  }
});
