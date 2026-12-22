export type Close = () => Promise<void>;

export type RunServiceOptions = {
  start(onRefused: (message: string) => void): Promise<Close>;
  report(message: string): void;
  exit(code: number): void;
};

export async function runService(options: RunServiceOptions): Promise<Close> {
  let close: Close | undefined;
  let refused = false;
  const shutdown = (c: Close) => {
    c().then(
      () => options.exit(1),
      () => options.exit(1),
    );
  };
  close = await options.start((message) => {
    if (refused) return;
    refused = true;
    options.report(message);
    if (close) shutdown(close);
  });
  if (refused) shutdown(close);
  return close;
}
