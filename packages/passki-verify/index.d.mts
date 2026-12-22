export interface AgentCheck {
  /** False for ordinary visitors. Nothing was sent anywhere for them. */
  signed: boolean;
  /** 'none' when unsigned. 'step_up' means a person should approve this one. */
  decision: 'none' | 'allow' | 'step_up' | 'challenge' | 'deny';
  reason: string;
  /** A verified Passki agent, e.g. "scout.passki.eth". */
  name: string | null;
  /** A verified Web Bot Auth agent: the address that publishes its key. */
  agentUrl: string | null;
  /** A passkey approved this agent. It does not show who used it. null: could not be checked. */
  human: boolean | null;
  /** True when someone who sees the signature could use it again until it expires. Common with Web Bot Auth. */
  reusable: boolean | null;
}
export interface VerifyOptions {
  /** Your site's own address, e.g. "https://shop.example". Required. */
  origin: string;
  /** The price of this request in dollars, if it has one. */
  amountUsd?: number | string;
  /** Above this many dollars the decision is 'step_up'. */
  maxAutonomousUsd?: number | string;
  timeoutMs?: number;
  api?: string;
  fetch?: typeof fetch;
}
export interface RequireOptions extends VerifyOptions {
  /** Only accept agents that a passkey approved. */
  human?: boolean;
  /** Refuse signatures that could be reused. Many Web Bot Auth agents sign that way today. */
  strict?: boolean;
  /** 'allow' lets ordinary, unsigned visitors through. Default: they get a 401. */
  unsigned?: 'allow' | 'refuse';
}
export function verifyAgent(request: Request, options: VerifyOptions): Promise<AgentCheck>;
export function requireAgent<R extends unknown[]>(
  handler: (request: Request, agent: AgentCheck, ...rest: R) => Response | Promise<Response>, options: RequireOptions,
): (request: Request, ...rest: R) => Promise<Response>;
export function expressAgent(options: RequireOptions): (req: any, res: any, next: (err?: unknown) => void) => Promise<void>;
export function honoAgent(options: RequireOptions): (c: any, next: () => Promise<void | Response>) => Promise<void | Response>;
