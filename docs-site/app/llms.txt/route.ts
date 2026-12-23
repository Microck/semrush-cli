import { operationCount } from '@/lib/operation-count';
import { source } from '@/lib/source';
export function GET() {
  return new Response(`# semrush-cli\n\nTypeScript + Effect CLI and MCP for ${operationCount} authenticated Semrush research and account operations. Sessions stored encrypted on your machine.\n\n` + source.getPages().map(page => `- [${page.data.title}](https://semrush.micr.dev${page.url}): ${page.data.description ?? ''}`).join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
