export function startTaskServer(cases?: Array<{ id: string; html: string }>): Promise<{
  port: number;
  urlFor(caseItem: { id: string }): string;
  close(): Promise<void>;
}>;
