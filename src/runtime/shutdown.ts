/**
 * Sinal de encerramento gracioso compartilhado entre os módulos.
 * O primeiro Ctrl+C pede o encerramento: a vaga em andamento termina e o loop para.
 */
let requested = false;
let resolveShutdown: () => void = () => undefined;
const shutdownPromise = new Promise<void>((resolve) => {
  resolveShutdown = resolve;
});

export function requestShutdown(): void {
  if (requested) return;
  requested = true;
  resolveShutdown();
}

export function isShutdownRequested(): boolean {
  return requested;
}

export function onShutdown(): Promise<void> {
  return shutdownPromise;
}
