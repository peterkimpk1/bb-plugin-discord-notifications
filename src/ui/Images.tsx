import { useEffect, useRef, useState } from 'react';
import type { ImageView } from '../rpc.ts';
import { useApi } from './api.ts';
import { cx } from './kit.tsx';

/**
 * A past message's images as intake stored them. Each thumbnail is read from the plugin's database
 * (`learning.image`) when it scrolls into view. Nothing here can reach Discord: the page never has a link.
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
      {shown ? <Full image={shown} /> : null}
    </div>
  );
}

/** The stored copy as an object URL, loaded once `ref` is on screen and released when it leaves the page. */
function useStoredImage(file: string | null, lazy: boolean) {
  const api = useApi();
  const ref = useRef<HTMLElement | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    if (!file) return;
    let live = true;
    let url: string | null = null;
    const load = async () => {
      try {
        const r = await api.call('learning.image', { file });
        if (!live) return;
        if (!r.ok) { setGone(true); return; }
        const bytes = Uint8Array.from(atob(r.base64), c => c.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: r.type }));
        setSrc(url);
      } catch { if (live) setGone(true); }
    };
    const el = ref.current;
    let io: IntersectionObserver | null = null;
    if (!lazy || !el || typeof IntersectionObserver === 'undefined') void load();
    else {
      io = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { io?.disconnect(); void load(); } }, { rootMargin: '200px' });
      io.observe(el);
    }
    return () => { live = false; io?.disconnect(); if (url) URL.revokeObjectURL(url); };
  }, [api, file, lazy]);
  return { ref, src, gone };
}

function Thumb({ image, open, onToggle }: { image: ImageView; open: boolean; onToggle: () => void }) {
  const { ref, src, gone } = useStoredImage(image.file, true);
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
  const { src, gone } = useStoredImage(image.file, false);
  if (gone) return <p className="text-xs text-muted-foreground">That image is no longer kept.</p>;
  return src ? <img src={src} alt={image.name} className="max-h-80 max-w-full rounded border border-border object-contain" /> : null;
}
