import { useEffect, useRef, useState } from 'react';
import type { ImageView } from '../rpc.ts';
import { useApi, type Api } from './api.ts';
import { cx } from './kit.tsx';
import { createQueue } from './loads.ts';

/** Every stored image this page reads goes through here: one read and one decode at a time. */
const loads = createQueue(1);
const THUMB = { width: 112, height: 80 };

/** The stored copy's bytes as a Blob, from the plugin's database (`learning.image`). Null when it is gone. */
async function stored(api: Api, file: string): Promise<Blob | null> {
  const r = await api.call('learning.image', { file });
  if (!r.ok) return null;
  return new Blob([Uint8Array.from(atob(r.base64), c => c.charCodeAt(0))], { type: r.type });
}

/** A small copy for a thumbnail. The original is decoded once, scaled down and let go. */
async function shrink(blob: Blob): Promise<Blob> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, Math.max(THUMB.width / bitmap.width, THUMB.height / bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b ?? blob), 'image/png'));
  } finally { bitmap.close(); }
}

/**
 * A past message's images as intake stored them. Thumbnails load when they scroll into view, one at
 * a time, as small copies; the full image loads only when it is opened. Nothing here can reach
 * Discord: the page never has a link.
 */
export function MessageImages({ images }: { images: ImageView[] | undefined }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!images?.length) return null;
  const kept = images.filter(i => i.state === 'stored' && i.file);
  const removed = images.filter(i => i.state === 'removed').length;
  const skipped = images.filter(i => i.state === 'skipped').length;
  const note = [removed && `${removed} removed to save space`, skipped && `${skipped} skipped`].filter(Boolean).join(' · ');
  const shown = kept.find(i => i.position === open);
  return (
    <div className="mt-1.5 grid gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {kept.map(i => <Thumb key={i.position} image={i} open={open === i.position} onToggle={() => setOpen(open === i.position ? null : i.position)} />)}
        {note ? <span className="text-xs text-muted-foreground">{note}</span> : null}
      </div>
      {shown ? <Full key={shown.position} image={shown} /> : null}
    </div>
  );
}

/** An object URL made by `make` once `ref` is on screen (or at once), released when it leaves the page. */
function useLoaded(file: string | null, make: (api: Api, file: string) => Promise<Blob | null>, lazy: boolean) {
  const api = useApi();
  const ref = useRef<HTMLElement | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    if (!file) return;
    const stop = new AbortController();
    let url: string | null = null;
    const load = () => loads.run(() => make(api, file), stop.signal).then(blob => {
      if (stop.signal.aborted) return;
      if (!blob) { setGone(true); return; }
      url = URL.createObjectURL(blob);
      setSrc(url);
    }, () => { if (!stop.signal.aborted) setGone(true); });
    const el = ref.current;
    let io: IntersectionObserver | null = null;
    if (!lazy || !el || typeof IntersectionObserver === 'undefined') void load();
    else {
      io = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { io?.disconnect(); void load(); } }, { rootMargin: '200px' });
      io.observe(el);
    }
    return () => { stop.abort(); io?.disconnect(); if (url) URL.revokeObjectURL(url); };
  }, [api, file, make, lazy]);
  return { ref, src, gone };
}

const thumbnail = async (api: Api, file: string) => { const blob = await stored(api, file); return blob && shrink(blob); };

function Thumb({ image, open, onToggle }: { image: ImageView; open: boolean; onToggle: () => void }) {
  const { ref, src, gone } = useLoaded(image.file, thumbnail, true);
  return (
    <button
      ref={el => { ref.current = el; }}
      type="button" onClick={onToggle} aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} ${image.name || 'image'}`} title={image.name}
      className={cx('flex h-10 w-14 items-center justify-center overflow-hidden rounded border bg-muted', open ? 'border-primary' : 'border-border')}
    >
      {src ? <img src={src} alt="" className="h-full w-full object-cover" /> : <span className="text-[10px] text-muted-foreground">{gone ? 'gone' : '…'}</span>}
    </button>
  );
}

function Full({ image }: { image: ImageView }) {
  const { src, gone } = useLoaded(image.file, stored, false);
  if (gone) return <p className="text-xs text-muted-foreground">That image is no longer kept.</p>;
  if (!src) return <p className="text-xs text-muted-foreground">Loading…</p>;
  return <img src={src} alt={image.name} width={image.width ?? undefined} height={image.height ?? undefined} className="h-auto max-h-80 w-auto max-w-full rounded border border-border object-contain" />;
}
