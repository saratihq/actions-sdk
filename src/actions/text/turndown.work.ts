import TurndownService from 'turndown';

export function markdownOf(html: string): string {
  const service = new TurndownService();
  service.remove('script');
  return service.turndown(html);
}
