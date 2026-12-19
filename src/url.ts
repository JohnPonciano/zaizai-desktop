import { isIP } from 'node:net'

// Porto de browser/service.py: o bot nunca navega para endereço interno,
// localhost ou IP privado — nem no computador da pessoa.

const INTERNAL_HOSTS = new Set(['localhost', 'api', 'browser', 'db', 'web', 'worker', 'bootstrap'])

function isPrivateIp(address: string): boolean {
  if (address.includes(':')) {
    const lower = address.toLowerCase()
    return lower === '::1' || lower.startsWith('fe8') || lower.startsWith('fe9') ||
      lower.startsWith('fea') || lower.startsWith('feb') || lower.startsWith('fc') ||
      lower.startsWith('fd') || lower.startsWith('ff')
  }
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some(Number.isNaN)) return false
  const [a, b] = parts
  return a === 10 || a === 127 || a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
}

function bareHost(hostname: string): string {
  // URL.hostname mantém os colchetes do IPv6 ("[::1]"); isIP precisa sem eles.
  return hostname.toLowerCase().replace(/^\[|\]$/g, '')
}

export function isInternalUrl(raw: string): boolean {
  let host: string
  try {
    host = bareHost(new URL(raw).hostname || '')
  } catch {
    return true
  }
  if (!host || INTERNAL_HOSTS.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
    return true
  }
  if (isIP(host)) return isPrivateIp(host)
  return false
}

function isLocalHost(hostname: string): boolean {
  const host = bareHost(hostname)
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true
  // Nome de um rótulo só ("web", "clinic-server") é DNS interno/LAN nesta máquina.
  if (host && !host.includes('.') && !host.includes(':')) return true
  return isIP(host) ? isPrivateIp(host) : false
}

function isMetadataHost(hostname: string): boolean {
  const host = bareHost(hostname)
  return host === '169.254.169.254' || host === 'metadata.google.internal'
}

/**
 * Normaliza o endereço digitado pelo bot/usuário; null = não permitido.
 * Sem allowPrivate (nuvem): nada de IP privado/loopback/nome interno.
 * Com allowPrivate (app desktop, PC da pessoa): a intranet dela é permitida —
 * inclusive http puro — exceto o endereço de metadados de nuvem.
 */
export function normalizeUrl(rawInput: string, options?: { allowPrivate?: boolean }): string | null {
  let value = rawInput.trim().slice(0, 2048)
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    value = value.includes('.') && !value.includes(' ')
      ? `https://${value}`
      : `https://www.google.com/search?q=${value.replace(/ /g, '+')}`
  }
  let parts: URL
  try {
    parts = new URL(value)
  } catch {
    return null
  }
  const port = parts.port ? Number(parts.port) : null
  const blocked = options?.allowPrivate
    ? isMetadataHost(parts.hostname)
    : isInternalUrl(value)
  if ((parts.protocol !== 'http:' && parts.protocol !== 'https:') ||
      blocked || parts.username || parts.password ||
      (!options?.allowPrivate && port !== null && ![80, 443].includes(port))) {
    return null
  }
  if (parts.protocol === 'http:' && !(options?.allowPrivate && isLocalHost(parts.hostname))) {
    parts.protocol = 'https:'
    if (parts.port === '80') parts.port = ''
  }
  return parts.href
}
