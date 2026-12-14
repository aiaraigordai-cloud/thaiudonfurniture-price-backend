import { NextResponse } from 'next/server';
import { R2_PUBLIC_URL } from '@/lib/r2';

export const dynamic = 'force-dynamic';

function isAllowedImageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    const r2Host = new URL(R2_PUBLIC_URL).hostname;
    const allowedHosts = new Set<string>([
      r2Host,
      'pub-5f55e2c74bac424b9086fa534205afe0.r2.dev',
    ]);
    return allowedHosts.has(parsed.hostname);
  } catch {
    return false;
  }
}

function sanitizeFilename(rawName: string | null, fallbackExt = 'jpg'): string {
  const cleaned = (rawName || `furniture-image.${fallbackExt}`)
    .replace(/[\r\n"\\/:*?<>|]+/g, '_')
    .trim();
  return cleaned || `furniture-image.${fallbackExt}`;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const targetUrl = searchParams.get('url');
    const filenameParam = searchParams.get('filename');
    const inlineMode = searchParams.get('inline') === '1';

    if (!targetUrl || !isAllowedImageUrl(targetUrl)) {
      return NextResponse.json({ error: 'Invalid or unsupported image URL' }, { status: 400 });
    }

    const upstream = await fetch(targetUrl, {
      headers: { Accept: 'image/*' },
    });

    if (!upstream.ok) {
      return NextResponse.json({ error: 'Failed to fetch image' }, { status: upstream.status });
    }

    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    const filename = sanitizeFilename(filenameParam, ext);
    const arrayBuffer = await upstream.arrayBuffer();

    return new NextResponse(arrayBuffer, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': `${inlineMode ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'CDN-Cache-Control': 'no-store',
        'Netlify-CDN-Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error: any) {
    console.error('Download image proxy error:', error);
    return NextResponse.json({ error: 'Unable to download image' }, { status: 500 });
  }
}
