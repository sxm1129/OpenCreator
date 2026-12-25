const assignmentSecretPattern =
  /([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|COOKIE|AUTH)[A-Z0-9_]*)=(?!\[REDACTED\])([^\s"',}\]]+)/gi;
const labeledSecretPattern =
  /(\b(?:password|passwd|token|api[\s_-]?key|x-api-(?:access-)?key|secret)\b\s*[:=]\s*)(?!\[REDACTED\])([^\s"',}\]]+)/gi;
const jsonSecretPattern =
  /("(?:[^"]*(?:password|passwd|token|api[_-]?key|access[_-]?key|private[_-]?key|secret|authorization|cookie|credential|session)[^"]*)"\s*:\s*")(?!\[REDACTED\])([^"]+)(")/gi;
const authorizationHeaderPattern =
  /(Authorization:\s*[A-Za-z][A-Za-z0-9._~-]*[\s;]+)(?!\[REDACTED\])([^\s"',}\]]+)/gi;
const cookieHeaderPattern =
  /((?:Set-)?Cookie:\s*)(?!\[REDACTED\])([^\r\n]+)/gi;
const standaloneBearerPattern =
  /(\bBearer\s+)(?!\[REDACTED\])(?=[A-Za-z0-9._~+/=-]*[A-Z0-9._~+/=-])([A-Za-z0-9._~+/=-]{8,})/g;
const agentCapabilityPattern = /\boccap_[A-Za-z0-9_-]+\b/g;
const krillinGatewayKeyPattern = /\bocllm_[A-Za-z0-9_-]+\b/g;
const standaloneOpenAiKeyPattern = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const googleApiKeyPattern = /\bAIza[0-9A-Za-z_-]{16,}\b/g;
const awsAccessKeyPattern = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const githubTokenPattern = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const jwtPattern = /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

export function redactText(input: string): string {
  return input
    .replace(jsonSecretPattern, '$1[REDACTED]$3')
    .replace(assignmentSecretPattern, (_match, key: string) => `${key}=[REDACTED]`)
    .replace(labeledSecretPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(authorizationHeaderPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(cookieHeaderPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(standaloneBearerPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
    .replace(agentCapabilityPattern, '[REDACTED]')
    .replace(krillinGatewayKeyPattern, '[REDACTED]')
    .replace(standaloneOpenAiKeyPattern, '[REDACTED]')
    .replace(googleApiKeyPattern, '[REDACTED]')
    .replace(awsAccessKeyPattern, '[REDACTED]')
    .replace(githubTokenPattern, '[REDACTED]')
    .replace(jwtPattern, '[REDACTED]');
}

export function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value === 'string') return redactText(value);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => (
    sensitiveKey(key)
      ? [key, '[REDACTED]']
      : [key, redactValue(entry)]
  )));
}

function sensitiveKey(key: string): boolean {
  return /(token|authorization|password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|cookie|auth|credential|session)/i.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
