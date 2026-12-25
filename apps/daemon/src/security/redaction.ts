const assignmentSecretPattern = /([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|COOKIE|AUTH)[A-Z0-9_]*)=(?!\[REDACTED\])([^\s"',}\]]+)/gi;
const labeledSecretPattern = /(\b(?:password|passwd|token|api[\s_-]?key|x-api-(?:access-)?key|secret)\b\s*[:=]\s*)(?!\[REDACTED\])([^\s"',}\]]+)/gi;
const authorizationHeaderPattern = /(Authorization:\s*[A-Za-z][A-Za-z0-9._~-]*[\s;]+)(?!\[REDACTED\])([^\s"',}\]]+)/gi;
const cookieHeaderPattern = /((?:Set-)?Cookie:\s*)(?!\[REDACTED\])([^\r\n]+)/gi;
const standaloneBearerPattern = /(\bBearer\s+)(?!\[REDACTED\])(?=[A-Za-z0-9._~+/=-]*[A-Z0-9._~+/=-])([A-Za-z0-9._~+/=-]{8,})/g;
const agentCapabilityPattern = /\boccap_[A-Za-z0-9_-]+\b/g;
const krillinGatewayKeyPattern = /\bocllm_[A-Za-z0-9_-]+\b/g;
const standaloneOpenAiKeyPattern = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const googleApiKeyPattern = /\bAIza[0-9A-Za-z_-]{16,}\b/g;
const awsAccessKeyPattern = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const githubTokenPattern = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const jwtPattern = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const REDACTED = '[REDACTED]';

export function redactText(input: string): string {
  return input
    .replace(assignmentSecretPattern, (_match, key: string) => `${key}=[REDACTED]`)
    .replace(labeledSecretPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(authorizationHeaderPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(cookieHeaderPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(standaloneBearerPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(agentCapabilityPattern, REDACTED)
    .replace(krillinGatewayKeyPattern, REDACTED)
    .replace(standaloneOpenAiKeyPattern, REDACTED)
    .replace(googleApiKeyPattern, REDACTED)
    .replace(awsAccessKeyPattern, REDACTED)
    .replace(githubTokenPattern, REDACTED)
    .replace(jwtPattern, REDACTED);
}

export function redactValue(input: unknown): unknown {
  if (typeof input === 'string') return redactText(input);
  if (Array.isArray(input)) return input.map(redactValue);
  if (typeof input !== 'object' || input === null) return input;
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      isSensitiveField(key) && !isAlreadyRedacted(value)
        ? REDACTED
        : redactValue(value)
    ])
  );
}

function isSensitiveField(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if ([
    'accesstoken',
    'accesskeyid',
    'accesskeysecret',
    'apikey',
    'authorization',
    'clientsecret',
    'cookie',
    'credential',
    'expiresat',
    'idtoken',
    'password',
    'passwd',
    'privatekey',
    'refreshtoken',
    'secret',
    'session',
    'setcookie',
    'token',
    'xapiaccesskey',
    'xapikey'
  ].includes(normalized)) {
    return true;
  }
  return /(apikey|apisecret|accesskey|privatekey|clientsecret|secretkey|authtoken|sessiontoken|refreshtoken|idtoken|accesstoken|passwd|password)/.test(normalized);
}

function isAlreadyRedacted(value: unknown): boolean {
  return typeof value === 'string'
    && (value === REDACTED || /^[A-Z0-9_]+=\[REDACTED\]$/i.test(value));
}
