// Netwerkbeveiliging: de archiefserver mag nooit interne adressen ophalen (SSRF).
// Zonder deze controle kan iemand de server laten "archiveren" wat op je eigen
// netwerk draait (router, NAS, cloud-metadata). Verplicht zodra de dienst publiek is.
const dns = require('node:dns').promises;
const net = require('node:net');
const http = require('node:http');

const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1'; // alleen voor tests

const list = (family, ranges) => {
  const b = new net.BlockList();
  for (const [ip, bits] of ranges) b.addSubnet(ip, bits, family);
  return b;
};
const PRIVATE_V4 = list('ipv4', [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]);
// IPv6: alleen gewone publieke adressen (2000::/3). Dat sluit ook ::ffff:a.b.c.d, NAT64 en lokale adressen uit.
const PUBLIC_V6 = list('ipv6', [['2000::', 3]]);
const TUNNEL_V6 = list('ipv6', [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]]); // kunnen een intern IPv4-adres verpakken

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return PRIVATE_V4.check(ip, 'ipv4');
  return !PUBLIC_V6.check(ip, 'ipv6') || TUNNEL_V6.check(ip, 'ipv6');
}

const bare = (hostname) => hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();

// Zoekt de adressen van een hostnaam op en weigert als er een intern adres bij zit.
async function resolvePublic(hostname) {
  const host = bare(hostname);
  if (!ALLOW_PRIVATE && (host === 'localhost' || /\.(localhost|local|internal)$/.test(host))) throw new Error('Intern adres');
  const family = net.isIP(host);
  const addrs = family ? [{ address: host, family }] : await dns.lookup(host, { all: true });
  if (!addrs.length || (!ALLOW_PRIVATE && addrs.some((a) => isPrivateIp(a.address)))) throw new Error('Intern adres');
  return addrs;
}

const cache = new Map(); // hostnaam -> { ok, at }
async function hostAllowed(hostname) {
  if (ALLOW_PRIVATE) return true;
  const host = bare(hostname);
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  const ok = await resolvePublic(host).then(() => true, () => false);
  cache.set(host, { ok, at: Date.now() });
  return ok;
}

// ---- Controlepunt (proxy) voor al het verkeer van Chromium ----
// Een controle op het eerste adres is niet genoeg: redirects, WebSockets en een DNS-antwoord
// dat intussen verandert, gaan daar langs. Deze proxy controleert elke verbinding en verbindt
// zelf met het gecontroleerde adres.
function connectTo(hostname, port) {
  return resolvePublic(hostname).then((addrs) => new Promise((resolve, reject) => {
    // Bij een IP-adres of na de controle: alleen de goedgekeurde adressen gebruiken.
    const lookup = (h, opts, cb) => (opts.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family));
    const socket = net.connect({ host: bare(hostname), port, lookup });
    socket.setTimeout(30_000, () => socket.destroy(new Error('Tijdslimiet')));
    socket.once('error', reject);
    socket.once('connect', () => { socket.setTimeout(0); resolve(socket); });
  }));
}

// Gewone http-verzoeken.
async function forward(req, res) {
  const url = new URL(req.url);
  if (url.protocol !== 'http:') throw new Error('Niet ondersteund');
  const socket = await connectTo(url.hostname, Number(url.port || 80));
  const headers = { ...req.headers, connection: 'close' };
  delete headers['proxy-connection'];
  const out = http.request({ createConnection: () => socket, method: req.method, path: url.pathname + url.search, headers });
  out.on('response', (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); r.on('error', () => res.destroy()); });
  out.on('error', () => res.destroy());
  res.on('close', () => socket.destroy());
  req.pipe(out);
}

// https en WebSockets: een tunnel naar het gecontroleerde adres.
async function tunnel(req, client, head) {
  const url = new URL('http://' + req.url);
  const socket = await connectTo(url.hostname, Number(url.port || 80));
  if (client.destroyed) return socket.destroy();
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head.length) socket.write(head);
  socket.on('error', () => client.destroy());
  socket.on('close', () => client.destroy());
  client.on('close', () => socket.destroy());
  socket.pipe(client).pipe(socket);
}

// Start de proxy op een vrije poort, alleen bereikbaar vanaf deze machine.
let proxyPromise = null;
function startProxy() {
  proxyPromise ||= new Promise((resolve, reject) => {
    // Bij een weigering breken we de verbinding af: een foutpagina zou anders als snapshot bewaard worden.
    const server = http.createServer((req, res) => { forward(req, res).catch(() => req.socket.destroy()); });
    server.on('connect', (req, client, head) => {
      client.on('error', () => client.destroy());
      tunnel(req, client, head).catch(() => client.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
    });
    server.on('upgrade', (req, client) => client.destroy());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.unref(); resolve(`http://127.0.0.1:${server.address().port}`); });
  });
  return proxyPromise;
}

// Maakt van gebruikersinvoer een nette http(s)-URL, of gooit een leesbare fout.
function normalizeUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('Geef een URL op.');
  if (raw.length > 2000) throw new Error('Die URL is te lang.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try { u = new URL(raw); } catch { throw new Error('Dat is geen geldige URL.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Alleen http- en https-adressen kunnen gearchiveerd worden.');
  if (u.username || u.password) throw new Error('URL\'s met een gebruikersnaam of wachtwoord worden niet gearchiveerd.');
  u.hash = '';
  return u.toString();
}

module.exports = { hostAllowed, normalizeUrl, isPrivateIp, startProxy };
