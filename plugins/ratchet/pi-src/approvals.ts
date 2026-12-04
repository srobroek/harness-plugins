import type { FrozenHashes } from "./workspace.ts"

export type SetupPacket = Record<string, unknown>
export type ApprovalAnswer = { kind: "approve" } | { kind: "revise"; feedback: string } | { kind: "abort" }
export type ApprovalRequest = { key: string; packet: SetupPacket; markdown: string }
export type ApprovalChannel = { name: string; ask(req: ApprovalRequest): Promise<ApprovalAnswer> }
export type ApprovalResult =
  | { status: "approved" | "current"; key: string }
  | { status: "revise"; key: string; feedback: string }
  | { status: "abort" | "no_ui"; key: string }
const nyi = (): never => {
  throw new Error("not implemented")
}
export const canonicalJson = (_v: unknown): string => nyi()
export const approvalKey = (_p: SetupPacket, _f: FrozenHashes): string => nyi()
export const isApprovalCurrent = (_s: string | null, _p: SetupPacket, _f: FrozenHashes): boolean => nyi()
export const dialogKind = (_c: { mode: string; hasUI: boolean }): "custom" | "select" | "none" => nyi()
export const requestApproval = async (_o: unknown): Promise<ApprovalResult> => nyi()
