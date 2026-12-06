-- Preserve only the hash for verification and an AES-GCM ciphertext for gated Store/Rider display.
-- Plaintext pickup codes are never stored in D1.
ALTER TABLE orders ADD COLUMN pickup_code_encrypted TEXT;
