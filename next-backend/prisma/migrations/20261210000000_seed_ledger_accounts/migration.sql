-- The ledger chart of accounts. Every payment, escrow, payout and refund
-- writes ledger lines against these codes, and settlement fails without them
-- ("Ledger account code not found"). They used to exist only if someone ran
-- src/scripts/seed.ledger.ts by hand; this makes every database have them.
-- Existing accounts are left untouched. Keep in step with seed.ledger.ts.

INSERT INTO "ledger_accounts" ("code", "name", "accountType", "description")
VALUES
  ('GATEWAY_CLEARING', 'Gateway Clearing', 'ASSET'::"LedgerAccountType", 'Money Paystack holds on behalf of Nextdor, not yet settled to bank'),
  ('BANK_MOMO_SETTLEMENT', 'Bank / MoMo Settlement', 'ASSET'::"LedgerAccountType", 'Funds settled from Paystack into the Nextdor bank or MoMo account'),
  ('PAYOUT_IN_TRANSIT', 'Payout In Transit', 'ASSET'::"LedgerAccountType", 'Vendor payout initiated but not yet confirmed by the gateway'),
  ('VENDOR_PAYABLE_PENDING', 'Vendor Payable — Pending Fulfilment', 'LIABILITY'::"LedgerAccountType", 'Vendor earnings owed, waiting for fulfilment to start'),
  ('VENDOR_PAYABLE_ESCROW', 'Vendor Payable — Escrow', 'LIABILITY'::"LedgerAccountType", 'Vendor earnings in the 48-hour inspection escrow window'),
  ('VENDOR_PAYABLE_AVAILABLE', 'Vendor Payable — Available', 'LIABILITY'::"LedgerAccountType", 'Vendor earnings cleared and eligible for payout'),
  ('VENDOR_PAYABLE_DISPUTED', 'Vendor Payable — Disputed', 'LIABILITY'::"LedgerAccountType", 'Vendor earnings frozen pending admin dispute resolution'),
  ('COURIER_PAYABLE', 'Courier Payable', 'LIABILITY'::"LedgerAccountType", 'Amount owed to outsourced courier partners from delivery fees'),
  ('DEFERRED_COMMISSION_REV', 'Deferred Commission Revenue', 'LIABILITY'::"LedgerAccountType", 'Commission collected but not yet recognised (recognise at order completion)'),
  ('DEFERRED_DELIVERY_REV', 'Deferred Delivery Revenue', 'LIABILITY'::"LedgerAccountType", 'Delivery fees collected but not yet recognised'),
  ('REFUNDS_PAYABLE', 'Refunds Payable', 'LIABILITY'::"LedgerAccountType", 'Amount owed back to customers (awaiting Paystack refund processing)'),
  ('COMMISSION_REVENUE', 'Commission Revenue', 'REVENUE'::"LedgerAccountType", 'Platform commission recognised when order completes (escrow cleared)'),
  ('DELIVERY_REVENUE', 'Delivery Revenue', 'REVENUE'::"LedgerAccountType", 'Delivery fee revenue recognised when order completes'),
  ('GATEWAY_FEE_EXPENSE', 'Gateway Fee Expense', 'EXPENSE'::"LedgerAccountType", 'Paystack collection fees (platform expense, not deducted from vendor)'),
  ('PAYOUT_FEE_EXPENSE', 'Payout Fee Expense', 'EXPENSE'::"LedgerAccountType", 'Paystack transfer fees charged when disbursing vendor payouts')
ON CONFLICT ("code") DO NOTHING;
