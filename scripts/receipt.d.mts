// Types for receipt.mjs so the TypeScript suites can import it.

export declare const RECEIPT_FORMAT: 'fledge-promotion-receipt'
export declare const RECEIPT_VERSION: 1
export declare const DEFAULT_RULES_PATH: string

export interface Receipt {
  format: string
  version: number
  tag: string
  commit: string
  artifacts: Record<string, string>
  rules: { path: string; sha256: string } | null
  evidence: { rows: number; sha256: string } | null
}

export interface ReceiptInput {
  root?: string
  tag: string
  rulesPath?: string | null
  evidencePath?: string | null
}

export interface VerifyResult {
  ok: boolean
  mismatches: string[]
}

export declare class ReceiptError extends Error {}

export declare function buildReceipt(input: ReceiptInput): Receipt
export declare function receiptJson(receipt: Receipt): string
export declare function verifyReceipt(input: { root?: string; receipt: Receipt | string }): VerifyResult
export declare function main(argv: string[]): number
