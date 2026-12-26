# VPAY Firestore Security Specification

## 1. Data Invariants
1. **Closed Account Universe**: Only document IDs `'ROX'` and `'ROSEY'` may exist under `/accounts/{accountId}`.
2. **Verified Authentication**: Every read and write requires `request.auth != null && request.auth.token.email_verified == true`.
3. **Strict Integer-Cent Conservation**: All inter-account debits from `ROX` MUST credit `ROSEY` by the exact same integer cent delta in the same atomic transaction (`getAfter` invariant), and vice versa.
4. **No Arbitrary Balance Creation**: Creating an account always starts at exactly `1000000` cents (`$10,000.00`). Updating `balanceCents` upward without a matching sender debit is restricted to either a bounded reward credit (`<= 1000000` cents per action) or an explicit reset to `1000000`.
5. **Immutable Financial Ledger**: Transaction documents, earn history entries, and claimed-task sentinels cannot be updated after creation (`allow update: if false`).
6. **Parent Existence (Master Gate)**: All subcollection writes check `exists(/databases/$(database)/documents/accounts/$(accountId))`.
7. **Strict Schemas & Temporal Integrity**: All creates enforce `hasAll` + `hasOnly` keys, string length bounds, ID regexes, `createdByUid == request.auth.uid`, and `request.time` server timestamps.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated read of `/accounts/ROSEY`**: Missing `request.auth`.
2. **Unverified email write to `/accounts/ROX`**: `email_verified == false`.
3. **Rogue account creation `/accounts/ADMIN`**: `accountId` not in `['ROX', 'ROSEY']`.
4. **Shadow field on account update**: `{ balanceCents: 990000, updatedAt: serverTimestamp(), isAdmin: true }`.
5. **One-sided free money debit/credit**: Decreasing `/accounts/ROX.balanceCents` without crediting `/accounts/ROSEY` by the exact same amount in the same transaction.
6. **Negative balance overdraft**: Updating `/accounts/ROX.balanceCents` to `-500`.
7. **Tampering with existing transaction**: Updating `/accounts/ROX/transactions/TX1` `amountCents`.
8. **Forged `createdByUid`**: Creating a transaction with `createdByUid: "someone-else"`.
9. **Client-spoofed timestamp**: Creating a transaction with `createdAt: new Date(2020, 0, 1)`.
10. **Poisoned ID string**: Creating `/accounts/ROX/transactions/` with a 500-char or symbol-laden ID.
11. **Oversized note payload**: Creating a transaction with a 5,000-char `note`.
12. **Excessive reward credit**: Crediting `balanceCents` by `+99999999` without a counterparty debit.
