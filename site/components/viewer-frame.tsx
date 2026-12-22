export function ViewerFrame({ src, title }: { src: string; title: string }) {
  return (
    <div className="viewer">
      <iframe src={src} title={title} loading="lazy" allow="fullscreen" />
    </div>
  );
}
