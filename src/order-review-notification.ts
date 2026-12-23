export type OrderReviewNotificationStatus = 'not_configured' | 'sent' | 'failed' | 'unconfirmed';

export async function notifyOrderReview(orderId: string | number): Promise<OrderReviewNotificationStatus> {
  const configured = process.env.ORDER_REVIEW_WEBHOOK_URL?.trim();
  if (!configured) return 'not_configured';

  try {
    const endpoint = new URL(configured);
    if (
      endpoint.protocol !== 'https:'
      || endpoint.host !== 'qyapi.weixin.qq.com'
      || endpoint.pathname !== '/cgi-bin/webhook/send'
      || endpoint.username
      || endpoint.password
      || !endpoint.searchParams.get('key')
    ) {
      return 'failed';
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'text',
        text: { content: `${orderId} 待审核`, mentioned_list: [], mentioned_mobile_list: [] },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return 'failed';
    const body = (await response.json()) as { errcode?: unknown } | null;
    return body?.errcode === 0 ? 'sent' : 'failed';
  } catch {
    return 'unconfirmed';
  }
}
