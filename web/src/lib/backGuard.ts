type BackGuard = () => boolean;

let active: BackGuard | null = null;

export function registerBackGuard(guard: BackGuard): () => void {
  active = guard;
  return () => {
    if (active === guard) active = null;
  };
}

export function runBackGuard(): boolean {
  return active?.() ?? false;
}
