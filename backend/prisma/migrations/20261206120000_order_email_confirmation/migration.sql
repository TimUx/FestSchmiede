-- Bestätigungslink in der Bestellmail: Online-Bestellungen werden erst nach Klick
-- auf den Link (oder Online-Zahlung / manueller Freigabe) an die Küche übergeben.
ALTER TABLE "Order"
  ADD COLUMN "email_confirm_token" TEXT,
  ADD COLUMN "email_confirmed_at" TIMESTAMP(3);

CREATE UNIQUE INDEX "Order_email_confirm_token_key" ON "Order"("email_confirm_token");
