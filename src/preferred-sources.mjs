import { isIP } from 'node:net';
import { resolve4 } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import bundledCatalog from './preferred-catalog.json' with { type: 'json' };

export const preferredLimits = ['10', '20', '100'];
export { bundledCatalog };

export function parsePreferredSelection(value, limits) {
  const entries = String(value || '').split(',').map(item => item.trim()).filter(Boolean);
  const marker = entries.find(item => item.startsWith('cfnew:')) || '';
  const params = new URLSearchParams(marker.slice(6));
  const ip = params.get('ip');
  const domain = params.get('domain');
  return {
    ip: limits.includes(ip) ? ip : '',
    domain: limits.includes(domain) ? domain : '',
    urls: entries.filter(item => !item.startsWith('cfnew:')).join(','),
  };
}

export function formatPreferredSelection(ip, domain, urls) {
  const marker = ip || domain ? `cfnew:ip=${ip}&domain=${domain}` : '';
  return [marker, urls].filter(Boolean).join(',');
}

const catalogUrl = 'https://raw.githubusercontent.com/byJoey/cfnew-panel/preferred-data/preferred-catalog.json';
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
let catalog = bundledCatalog;
let nextRead = 0;
let refresh;

function isCatalog(value) {
  function validHosts(rows, min, validate) {
    return Array.isArray(rows) && rows.length >= min && rows.length <= 100 && new Set(rows).size === rows.length
      && rows.every(host => typeof host === 'string' && validate(host));
  }
  function validDefault(rows, version) {
    return Array.isArray(rows) && rows.length > 0 && rows.length <= 100 && rows.every(row =>
      typeof row?.ip === 'string' && isIP(row.ip) === version && typeof row.isp === 'string'
      && row.isp.length <= 24 && typeof row.colo === 'string' && row.colo.length <= 12);
  }
  return value?.version === 1 && validHosts(value.domains, 100, host => hostname.test(host) && !isIP(host))
    && validHosts(value.ips, 20, ip => isIP(ip) !== 0)
    && validDefault(value.defaultIpv4, 4) && validDefault(value.defaultIpv6, 6);
}

const regionalProxyHosts = [
  { region: 'JP', host: 'ProxyIP.JP.CMLiussss.net', preferColos: ['NRT', 'KIX', 'FUK', 'OKA'] },
  { region: 'KR', host: 'ProxyIP.KR.CMLiussss.net', preferColos: ['ICN'] },
  { region: 'SG', host: 'ProxyIP.SG.CMLiussss.net', preferColos: ['SIN'] },
  { region: 'HK', host: 'ProxyIP.HK.CMLiussss.net', preferColos: ['HKG'] },
  { region: 'US', host: 'ProxyIP.US.CMLiussss.net', preferColos: ['SJC', 'LAX', 'SEA', 'EWR', 'IAD', 'ORD', 'DFW'] },
  { region: 'DE', host: 'ProxyIP.DE.CMLiussss.net', preferColos: ['FRA', 'DUS', 'MUC', 'HAM', 'BER'] },
  { region: 'GB', host: 'ProxyIP.GB.CMLiussss.net', preferColos: ['LHR', 'MAN', 'EDI'] },
  { region: 'NL', host: 'ProxyIP.NL.CMLiussss.net', preferColos: ['AMS'] },
  { region: 'SE', host: 'ProxyIP.SE.CMLiussss.net', preferColos: ['ARN'] },
  { region: 'FI', host: 'ProxyIP.FI.CMLiussss.net', preferColos: ['HEL'] },
];

let regionalRows = [];
let regionalNextRead = 0;

function probeTraceColo(ip, timeout = 2200) {
  return new Promise((resolve) => {
    const req = httpsRequest({
      host: ip, port: 443, path: '/cdn-cgi/trace', method: 'GET',
      servername: 'cloudflare.com', headers: { Host: 'cloudflare.com' },
      rejectUnauthorized: false, timeout,
    }, (res) => {
      let body = '';
      res.on('data', chunk => { if (body.length < 1024) body += chunk; });
      res.on('end', () => {
        const colo = (body.match(/colo=([A-Z]{3})/) || [])[1] || '';
        resolve(res.statusCode === 200 && colo ? { ip, colo } : null);
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function resolveIpv4List(host) {
  try {
    const ips = (await resolve4(host)).filter(ip => isIP(ip) === 4);
    if (ips.length) return ips;
  } catch {}
  try {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, {
      headers: { Accept: 'application/dns-json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const data = await res.json();
      return (data.Answer || []).map(a => a.data).filter(ip => isIP(ip) === 4);
    }
  } catch {}
  return [];
}

async function loadRegionalProxyIps() {
  if (Date.now() < regionalNextRead && regionalRows.length) return regionalRows;
  const groups = await Promise.all(regionalProxyHosts.map(async ({ host, preferColos }) => {
    try {
      const ips = (await resolveIpv4List(host)).slice(0, 6);
      if (!ips.length) return [];
      const probed = (await Promise.all(ips.map(ip => probeTraceColo(ip, 1500)))).filter(Boolean);
      if (probed.length) {
        const exact = probed.filter(item => preferColos.includes(item.colo));
        return (exact.length ? exact : probed).slice(0, 2).map(({ ip, colo }) => ({ ip, isp: '反代', colo }));
      }
      // IPv6-only host cannot probe IPv4 directly; use fresh DNS-resolved IPs directly.
      return ips.slice(0, 2).map(ip => ({ ip, isp: '反代', colo: preferColos[0] }));
    } catch {
      return [];
    }
  }));
  const seen = new Set();
  const merged = [];
  for (const row of groups.flat()) {
    if (!seen.has(row.ip)) {
      seen.add(row.ip);
      merged.push(row);
    }
  }
  if (merged.length) {
    regionalRows = merged;
    regionalNextRead = Date.now() + 15 * 60 * 1000;
  }
  return regionalRows;
}

export function loadPreferredCatalog() {
  if (refresh) return refresh;
  if (Date.now() < nextRead) return Promise.resolve(catalog);
  refresh = (async () => {
    try {
      const [response, extra] = await Promise.all([
        fetch(catalogUrl, { signal: AbortSignal.timeout(2500) }).catch(() => null),
        loadRegionalProxyIps().catch(() => []),
      ]);
      let base = catalog;
      if (response?.ok) {
        const data = await response.json();
        if (isCatalog(data)) base = data;
      }
      if (extra.length) {
        const seen = new Set(base.defaultIpv4.map(r => r.ip));
        const extraUnique = extra.filter(r => !seen.has(r.ip));
        catalog = { ...base, defaultIpv4: [...base.defaultIpv4, ...extraUnique] };
      } else {
        catalog = base;
      }
    } catch {
      // 发布地址短时无法读取时，继续使用已加载的榜单。
    } finally {
      nextRead = Date.now() + 5 * 60 * 1000;
      refresh = undefined;
    }
    return catalog;
  })();
  return refresh;
}

export function selectPreferredIps(snapshot, limit, config) {
  if (limit) {
    return snapshot.ips.filter(ip => config[isIP(ip) === 4 ? 'ipv4' : 'ipv6'] !== 'no')
      .slice(0, Number(limit)).map(ip => ({ ip, port: 443, isp: '优选IP' }));
  }
  const ipv4 = config.ipv4 === 'no' ? [] : snapshot.defaultIpv4;
  const ipv6 = config.ipv6 === 'no' ? [] : snapshot.defaultIpv6;
  return [...ipv4, ...ipv6].filter(({ isp }) =>
    (!isp.includes('移动') || config.ispMobile !== 'no')
    && (!isp.includes('联通') || config.ispUnicom !== 'no')
    && (!isp.includes('电信') || config.ispTelecom !== 'no'));
}

export async function rankedPreferredResponse(path, method, load = loadPreferredCatalog) {
  const match = path.match(/^\/preferred\/(ip|domain)\/top(10|20|100)\.txt$/);
  if (!match) return null;
  const snapshot = await load();
  const ipList = match[1] === 'ip';
  const items = ipList ? snapshot.ips : snapshot.domains;
  const remark = ipList ? '优选IP' : '优选域名';
  const text = items.slice(0, Number(match[2])).map(host => `${isIP(host) === 6 ? `[${host}]` : host}:443#${remark}`).join('\n') + '\n';
  return new Response(method === 'HEAD' ? null : text, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
  });
}

export function uniquePreferredLinks(links) {
  const seen = new Set();
  return links.filter(link => {
    let key = link;
    try {
      const url = new URL(link);
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      key = `${url.protocol}|${host}|${url.port}|${url.searchParams.get('type')}`;
    } catch {
      // 保留旧版允许的手填内容。
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
