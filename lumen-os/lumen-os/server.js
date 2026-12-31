// Lumen OS: serves the desktop and runs a real Chromium whose screen is streamed into the Browser app.
const http = require('http');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
// Only this computer may control the browser. Checking Host/Origin stops other websites from hijacking it.
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const ORIGINS = HOSTS.flatMap(h => [`http://${h}`, `https://${h}`]);
// GitHub Codespaces reaches us through its own private HTTPS address.
const { CODESPACE_NAME, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: DOMAIN } = process.env;
if (CODESPACE_NAME && DOMAIN) {
  const host = `${CODESPACE_NAME}-${PORT}.${DOMAIN}`;
  HOSTS.push(host);
  ORIGINS.push(`https://${host}`);
}

function toURL(input) {
  const s = input.trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?([/?#]|$)/i.test(s)) return 'http://' + s;
  if (/^([^\s/?#:]+\.[a-z\u00a1-\uffff]{2,}|(\d{1,3}\.){3}\d{1,3})(:\d+)?([/?#]\S*)?$/i.test(s)) return 'https://' + s;
  return 'https://duckduckgo.com/?q=' + encodeURIComponent(s);
}

let launching;
function getBrowser() {
  launching ||= puppeteer.launch({
    pipe: true, // no open debugging port
    userDataDir: path.join(__dirname, 'profile'), // keeps logins and cookies
    args: process.env.NO_SANDBOX ? ['--no-sandbox'] : [],
  }).then(b => {
    b.on('disconnected', () => { launching = null; });
    return b;
  }, e => { launching = null; throw e; });
  return launching;
}

const popups = new Map(); // id -> page waiting for its own OS window
let nextPopup = 1;

function session(ws, popupId) {
  const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o));
  let dialog, timer;

  const ready = (async () => {
    const browser = await getBrowser();
    let page = popups.get(popupId);
    popups.delete(popupId);
    page ||= await browser.newPage({ type: 'window' });
    // Some sites refuse the "Headless" label even though a person is at the controls.
    await page.setUserAgent((await browser.userAgent()).replace('HeadlessChrome', 'Chrome'));
    const cdp = await page.createCDPSession();

    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      // Acknowledge only after sending, so a slow connection slows the stream instead of piling up.
      const ack = () => cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (ws.readyState === 1) ws.send(Buffer.from(data, 'base64'), ack);
    });
    page.on('dialog', d => {
      dialog = d;
      send({ type: 'dialog', kind: d.type(), message: d.message(), value: d.defaultValue() });
    });
    page.on('popup', p => {
      if (!p) return;
      const id = String(nextPopup++);
      popups.set(id, p);
      send({ type: 'popup', id });
    });
    page.on('close', () => ws.close());

    let last = '';
    const poll = async () => {
      const state = { type: 'state', url: page.url(), title: await page.title().catch(() => '') };
      const json = JSON.stringify(state);
      if (json !== last) { last = json; send(state); }
      if (ws.readyState === 1) timer = setTimeout(poll, 400);
    };
    poll();
    return { page, cdp };
  })();
  ready.catch(e => { console.error(e); send({ type: 'error', message: 'Chromium did not start: ' + e.message }); });

  async function handle({ page, cdp }, m) {
    if (m.type === 'resize') {
      const clamp = n => Math.max(200, Math.min(2560, Math.round(n) || 0));
      await cdp.send('Page.stopScreencast');
      await page.setViewport({ width: clamp(m.width), height: clamp(m.height) });
      await page.bringToFront();
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80 });
    } else if (m.type === 'go') await page.goto(toURL(m.url));
    else if (m.type === 'back') await page.goBack();
    else if (m.type === 'forward') await page.goForward();
    else if (m.type === 'reload') await page.reload();
    else if (m.type === 'mouse') await cdp.send('Input.dispatchMouseEvent', m.event);
    else if (m.type === 'key') await cdp.send('Input.dispatchKeyEvent', m.event);
    else if (m.type === 'text') await cdp.send('Input.insertText', { text: m.text });
    else if (m.type === 'compose') await cdp.send('Input.imeSetComposition', { text: m.text, selectionStart: m.text.length, selectionEnd: m.text.length });
    else if (m.type === 'dialog' && dialog) {
      const d = dialog;
      dialog = null;
      await (m.accept ? d.accept(m.text) : d.dismiss());
    }
  }

  ws.on('message', async data => {
    try { await handle(await ready, JSON.parse(data)); }
    catch (e) { if (!/ERR_ABORTED|Target closed|Session closed/.test(e.message)) send({ type: 'error', message: e.message }); }
  });
  ws.on('close', async () => {
    clearTimeout(timer);
    try { await (await ready).page.close(); } catch {}
  });
}

const server = http.createServer((req, res) => {
  if (!HOSTS.includes(req.headers.host)) return res.writeHead(403).end();
  if (req.url !== '/') return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' });
  fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
});

const wss = new WebSocketServer({
  server,
  verifyClient: ({ origin, req }) => HOSTS.includes(req.headers.host) && ORIGINS.includes(origin),
});
wss.on('connection', (ws, req) => session(ws, new URL(req.url, 'http://x').searchParams.get('popup')));

if (require.main === module) {
  server.listen(PORT, '127.0.0.1', () => console.log(`Lumen OS is running: open http://localhost:${PORT}`));
}
module.exports = { server, toURL, getBrowser, PORT };
