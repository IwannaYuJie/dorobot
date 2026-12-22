const requests = new Set<(threadId: string) => void>();

export function requestFilesAndLinks(threadId: string) {
  for (const request of requests) request(threadId);
}

export function onFilesAndLinksRequest(request: (threadId: string) => void) {
  requests.add(request);
  return () => { requests.delete(request); };
}
