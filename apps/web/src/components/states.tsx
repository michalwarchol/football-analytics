export function LoadingState({ label }: { label: string }) {
  return <p className="rounded-xl border border-border bg-card px-4 py-8 text-sm text-muted">{label}</p>;
}

export function ErrorState({ message }: { message: string }) {
  return (
    <p className="rounded-xl border border-red-900 bg-red-950/40 px-4 py-8 text-sm text-red-200">
      {message}
    </p>
  );
}

export function EmptyState({ message }: { message: string }) {
  return <p className="rounded-xl border border-dashed border-border px-4 py-8 text-sm text-muted">{message}</p>;
}
