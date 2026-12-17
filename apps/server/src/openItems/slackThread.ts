export const SLACK_TS_SEGMENT = /^\d+\.\d+$/;

export const canonicalSlackTs = (value: string) => value.replace(".", "");

// A reported child reply may carry its parent thread only in a composite `channel:thread_ts` key.
export const slackItemThreadTs = (item: {
  readonly url: string;
  readonly conversationKey: string;
}): string | null => {
  const urlTs = URL.parse(item.url)?.searchParams.get("thread_ts");
  if (urlTs && SLACK_TS_SEGMENT.test(urlTs)) return urlTs;
  return slackKeyThreadTs(item.conversationKey);
};

export const slackKeyThreadTs = (key: string) => {
  const segment = key.split(":").at(-1);
  return key.includes(":") && segment !== undefined && SLACK_TS_SEGMENT.test(segment)
    ? segment
    : null;
};
