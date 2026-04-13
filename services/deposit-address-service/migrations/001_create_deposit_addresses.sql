-- M7: Deposit Address Service
-- One active address per (user, chain, asset). Addresses are never deleted —
-- deprecated addresses remain for historical tx resolution.

CREATE TABLE deposit_addresses (
  id                          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                     UUID          NOT NULL,
  institution_id              UUID,
  chain                       VARCHAR(20)   NOT NULL,    -- 'ETHEREUM','BITCOIN','TRON','POLYGON'
  asset_symbol                VARCHAR(20)   NOT NULL,    -- 'USDT','USDC','ETH','BTC'
  address                     VARCHAR(200)  NOT NULL,
  address_tag                 VARCHAR(100),              -- memo/tag for chains that require it (XRP, XLM, EOS)
  address_format              VARCHAR(20)   NOT NULL DEFAULT 'STANDARD', -- 'STANDARD','LEGACY','BECH32'
  fireblocks_vault_account_id VARCHAR(100),
  fireblocks_asset_id         VARCHAR(50),               -- e.g. 'ETH', 'USDT_ERC20', 'BTC'
  derivation_path             VARCHAR(100),
  status                      VARCHAR(20)   NOT NULL DEFAULT 'ACTIVE'
                              CHECK (status IN ('ACTIVE','DEPRECATED')),
  created_at                  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- One active address per user/chain/asset combination (idempotent generation)
CREATE UNIQUE INDEX ux_deposit_addresses_active
  ON deposit_addresses (user_id, chain, asset_symbol)
  WHERE status = 'ACTIVE';

-- Fast lookup by address+chain (used by M8 to resolve tx ownership)
CREATE UNIQUE INDEX ux_deposit_addresses_lookup
  ON deposit_addresses (address, chain);

-- Lookup all addresses for a user (balance page, address book)
CREATE INDEX ix_deposit_addresses_user ON deposit_addresses (user_id);

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;
CREATE TRIGGER deposit_addresses_updated_at
  BEFORE UPDATE ON deposit_addresses
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
