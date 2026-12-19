import { AsyncLocalStorage } from "node:async_hooks";

export interface Client {
  ip?: string;
  forwarded: boolean;
}

const clients = new AsyncLocalStorage<Client>();
const FORWARDING = ["x-forwarded-for", "forwarded", "x-real-ip"];

export const currentClient = (): Client | undefined => clients.getStore();

export const atIngress = <T>(
  req: Request,
  resolve: (r: Request) => string | undefined,
  fn: () => T,
): T =>
  clients.getStore()
    ? fn()
    : clients.run(
        { ip: resolve(req), forwarded: FORWARDING.some((h) => req.headers.has(h)) },
        fn,
      );

export const asInternal = <T>(fn: () => T): T =>
  clients.run({ ip: "127.0.0.1", forwarded: false }, fn);
