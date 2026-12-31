// End-to-end check: drive the OS like a person and use the Browser app on a small local page.
process.env.PORT ||= '3123';
const assert = require('assert');
const http = require('http');
const puppeteer = require('puppeteer');
const WebSocket = require('ws');
const { server, toURL, getBrowser, PORT } = require('./server');

const site = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(req.url === '/next' ? '<title>next page</title>' : `<title>test page</title><body style="margin:0">
    <input style="position:fixed;left:0;top:0;width:300px;height:50px" oninput="document.title=this.value">
    <a href="/next" target="_blank" style="position:fixed;left:0;top:100px;width:300px;height:50px">new window</a>`);
});

(async () => {
  assert.equal(toURL('example.com'), 'https://example.com');
  assert.equal(toURL('localhost:8080/a'), 'http://localhost:8080/a');
  assert.match(toURL('how to boil eggs'), /duckduckgo.*q=how%20to/);
  assert.match(toURL('file:///etc/passwd'), /^https:\/\/duckduckgo/);

  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  await new Promise(r => site.listen(0, '127.0.0.1', r));

  await new Promise((resolve, reject) => {
    const bad = new WebSocket(`ws://localhost:${PORT}/ws`, { origin: 'http://evil.example' });
    bad.on('open', () => reject(new Error('foreign origin was allowed')));
    bad.on('error', resolve);
  });

  const user = await puppeteer.launch({ args: process.env.NO_SANDBOX ? ['--no-sandbox'] : [] });
  const os = await user.newPage();
  await os.setViewport({ width: 1280, height: 800 });
  const errors = [];
  os.on('pageerror', e => errors.push(e.message));
  await os.goto(`http://localhost:${PORT}`);
  await new Promise(r => setTimeout(r, 1800)); // boot animation
  await os.click('#dock [data-app="browser"]');
  await os.waitForSelector('.win input');
  await new Promise(r => setTimeout(r, 1500));
  await os.type('.win input', `localhost:${site.address().port}`);
  await os.keyboard.press('Enter');
  const title = text => os.waitForFunction(t => [...document.querySelectorAll('.bar b')].some(b => b.textContent === t), { timeout: 10000 }, text);
  await title('test page');
  await os.waitForFunction(() => document.querySelector('canvas').width > 300);
  const box = await (await os.$('canvas')).boundingBox();

  await os.mouse.click(box.x + 100, box.y + 25);
  await os.keyboard.type('Hi there');
  await title('Hi there');
  await os.keyboard.sendCharacter(' 한글');
  await title('Hi there 한글');
  await os.screenshot({ path: process.env.SHOT || 'screenshot.png' });

  await os.mouse.click(box.x + 100, box.y + 125);
  await title('next page');
  assert.equal(await os.$$eval('.win', w => w.length), 2, 'link with target=_blank opens a second window');
  await new Promise(r => setTimeout(r, 1000));
  assert.ok(await os.$$eval('canvas', c => c[1].width > 300), 'popup window is streaming');
  assert.deepEqual(errors, []);

  // every app opens, animates and closes without script errors
  await os.evaluate(() => [...windows].forEach(w => w.close()));
  for (const app of await os.evaluate(() => Object.keys(APPS))) {
    await os.evaluate(a => launch(a), app);
    await new Promise(r => setTimeout(r, 350));
  }
  const sum = await os.evaluate(async () => {
    launch('calculator');
    for (const k of ['7', '×', '6', '=']) [...document.querySelectorAll('.calc button')].find(b => b.textContent === k).click();
    return document.querySelector('.calc output').textContent;
  });
  assert.equal(sum, '42');
  await os.evaluate(() => [...windows].forEach(w => w.close()));
  assert.deepEqual(errors, []);

  console.log('All checks passed');
  await user.close();
  await (await getBrowser()).close();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
