import type { ExtensionMessage, MessageResponse } from '@/shared/types';
import { extractDomain } from '@/shared/url-utils';

export async function sendRuntimeMessage<T>(message: ExtensionMessage): Promise<T> {
  const response = (await chrome.runtime.sendMessage(message)) as MessageResponse<T> | undefined;
  if (!response) {
    throw new Error('擴充功能背景服務未回應，請稍後重試');
  }
  if (!response.ok) {
    throw new Error(response.error || '操作失敗');
  }
  return response.data as T;
}

let refererRuleSeq = 1;

export function allocateRefererRuleId(base = 90_000, span = 8_000): number {
  return base + (refererRuleSeq++ % span);
}

export function expandRuleDomains(
  urlsOrHosts: Array<string | undefined>,
  includeParentDomain = true
): string[] {
  const domains = new Set<string>();
  for (const raw of urlsOrHosts) {
    if (!raw) continue;
    let host = '';
    if (/^https?:\/\//i.test(raw)) {
      host = extractDomain(raw);
    } else if (!raw.includes('/') && !raw.includes(' ') && raw.includes('.')) {
      host = raw.trim().toLowerCase();
    }
    if (!host || host === 'data-url' || host === 'unknown') continue;
    domains.add(host);
    if (includeParentDomain) {
      const parts = host.split('.');
      if (parts.length >= 3) {
        domains.add(parts.slice(-2).join('.'));
      }
    }
  }
  return Array.from(domains);
}

export async function setHlsRefererRule(
  ruleId: number,
  domains: string[],
  referer: string
): Promise<void> {
  await sendRuntimeMessage({
    type: 'SET_HLS_REFERER_RULE',
    payload: { ruleId, domains, referer },
  }).catch(() => {});
}

export async function clearHlsRefererRule(ruleId: number): Promise<void> {
  await sendRuntimeMessage({
    type: 'CLEAR_HLS_REFERER_RULE',
    payload: { ruleId },
  }).catch(() => {});
}
