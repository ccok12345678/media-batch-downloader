import type { ExtensionMessage, MessageResponse } from '@/shared/types';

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
