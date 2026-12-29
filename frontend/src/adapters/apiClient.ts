/**
 * Browser adapter facade over apiClient for Living Card hands-free replies.
 */

import { ApiError, apiClient } from '../core/apiClient';
import type { NudgeReplyRequest, NudgeReplyResponse } from '../core/types';

export { ApiError, apiClient };

export function sendNudgeReply(
  payload: NudgeReplyRequest,
  signal?: AbortSignal,
): Promise<NudgeReplyResponse> {
  return apiClient.sendNudgeReply(payload, signal);
}
