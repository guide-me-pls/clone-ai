import { sendEmail, type SmtpConfig, type SmtpMessage } from "../reporting/smtp-sender.ts";
import type {
  ActionConnector,
  ConnectorActionContext,
  ConnectorActionDefinition,
  ConnectorActionResult,
} from "./action-connector.ts";

/**
 * A governed SMTP action connector. It can send one plain-text email after the
 * Kernel has approved the step and verified its network scope. The connector
 * itself holds no authority; credentials are resolved from the owner's
 * environment by the registry, never stored in connectors.json.
 *
 * 受治理的 SMTP 动作连接器。Kernel 已批准步骤并核对 network Scope 后，它才能发送一封
 * 纯文本邮件。连接器本身不持有权限；凭据由注册表从所有者环境变量解析，绝不写进
 * connectors.json。
 */
export interface EmailActionConnectorOptions {
  id?: string;
  host: string;
  port?: number;
  from: string;
  to?: string;
  user?: string;
  pass?: string;
  secure?: boolean;
  startTls?: boolean;
  /** Test seam: replace the SMTP sender. 测试切口：替换 SMTP 发送器。 */
  send?: typeof sendEmail;
}

export class EmailActionConnector implements ActionConnector {
  readonly id: string;
  readonly label = "Email (SMTP)";
  readonly scope: string;
  readonly actions: readonly ConnectorActionDefinition[];
  readonly #options: EmailActionConnectorOptions;
  readonly #send: typeof sendEmail;

  constructor(options: EmailActionConnectorOptions) {
    this.id = options.id ?? "email-action";
    this.#options = options;
    this.#send = options.send ?? sendEmail;
    this.scope = `Send email through ${options.host} as ${options.from}`;
    this.actions = [{
      name: "send",
      description: "Send one plain-text email to the configured recipient or the explicit to address.",
      risk: "external_side_effect" as const,
      requiredScopes: [{ domain: "network" as const, resource: options.host, access: "write" as const }],
    }];
  }

  async execute(
    action: string,
    input: Record<string, unknown>,
    context: ConnectorActionContext,
  ): Promise<ConnectorActionResult> {
    if (action !== "send") {
      return { ok: false, summary: "Unknown email action", error: `Unknown email action: ${action}` };
    }
    if (context.signal.aborted) {
      return { ok: false, summary: "Email send cancelled", error: "Email send was cancelled before it started." };
    }
    const recipient = input.to === undefined
      ? this.#options.to
      : typeof input.to === "string" ? input.to.trim() : "";
    const subject = input.subject;
    const text = input.text;
    if (recipient === undefined || recipient.length === 0 || typeof subject !== "string" || typeof text !== "string") {
      return {
        ok: false,
        summary: "Invalid email action arguments",
        error: "Email send requires a recipient (to or configured target), a string subject and a string text body.",
      };
    }
    const config: SmtpConfig = {
      host: this.#options.host,
      port: this.#options.port ?? (this.#options.secure === true ? 465 : 587),
      from: this.#options.from,
      to: recipient,
      ...(this.#options.user === undefined ? {} : { user: this.#options.user }),
      ...(this.#options.pass === undefined ? {} : { pass: this.#options.pass }),
      ...(this.#options.secure === undefined ? {} : { secure: this.#options.secure }),
      ...(this.#options.startTls === undefined ? {} : { startTls: this.#options.startTls }),
    };
    const message: SmtpMessage = { subject, text };
    try {
      await this.#send(config, message);
    } catch (error: unknown) {
      return {
        ok: false,
        summary: "Email send failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ok: true,
      summary: `Sent email to ${recipient}`,
      locator: `smtp://${this.#options.host}/${encodeURIComponent(recipient)}#${context.operationId}`,
    };
  }
}
