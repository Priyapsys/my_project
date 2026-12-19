#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, String};

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_BUMP_AMOUNT: u32 = 7 * DAY_IN_LEDGERS;
const INSTANCE_LIFETIME_THRESHOLD: u32 = DAY_IN_LEDGERS;
const PERSISTENT_BUMP_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;
const PERSISTENT_LIFETIME_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ContractError {
    NotInitialized = 1,
    AlreadyExists = 2,
    Unauthorized = 3,
    AlreadyInitialized = 4,
    InvalidInput = 5,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettlementProof {
    pub batch_id: String,
    pub batch_hash: String,
    pub submitter: Address,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Submitter(Address),
    Batch(String),
}

#[contract]
pub struct SettlementProofContract;

#[contractimpl]
impl SettlementProofContract {
    /// Initialize the contract with an administrator address (one-time).
    pub fn initialize(env: Env, admin: Address) -> Result<(), ContractError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(ContractError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
        Ok(())
    }

    /// Grant or revoke settlement submission permission for an address.
    pub fn set_submitter(
        env: Env,
        admin: Address,
        submitter: Address,
        allowed: bool,
    ) -> Result<(), ContractError> {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(ContractError::NotInitialized)?;
        admin.require_auth();
        if admin != stored_admin {
            return Err(ContractError::Unauthorized);
        }
        let key = DataKey::Submitter(submitter);
        if allowed {
            env.storage().instance().set(&key, &true);
        } else {
            env.storage().instance().remove(&key);
        }
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
        Ok(())
    }

    /// Record a new settlement batch hash. Prevents duplicate batch IDs and enforces auth.
    pub fn record_settlement(
        env: Env,
        caller: Address,
        batch_id: String,
        batch_hash: String,
    ) -> Result<SettlementProof, ContractError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(ContractError::NotInitialized)?;

        caller.require_auth();

        let is_authorized = caller == admin
            || env
                .storage()
                .instance()
                .get::<DataKey, bool>(&DataKey::Submitter(caller.clone()))
                .unwrap_or(false);

        if !is_authorized {
            return Err(ContractError::Unauthorized);
        }

        if batch_id.len() == 0 || batch_hash.len() == 0 {
            return Err(ContractError::InvalidInput);
        }

        let batch_key = DataKey::Batch(batch_id.clone());
        if env.storage().persistent().has(&batch_key) {
            return Err(ContractError::AlreadyExists);
        }

        let proof = SettlementProof {
            batch_id,
            batch_hash,
            submitter: caller,
            timestamp: env.ledger().timestamp(),
        };

        env.storage().persistent().set(&batch_key, &proof);
        env.storage().persistent().extend_ttl(
            &batch_key,
            PERSISTENT_LIFETIME_THRESHOLD,
            PERSISTENT_BUMP_AMOUNT,
        );
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);

        Ok(proof)
    }

    /// Verify whether a batch_id is recorded on-chain with the exact expected batch_hash.
    pub fn verify_settlement(env: Env, batch_id: String, batch_hash: String) -> bool {
        let batch_key = DataKey::Batch(batch_id);
        match env
            .storage()
            .persistent()
            .get::<DataKey, SettlementProof>(&batch_key)
        {
            Some(proof) => proof.batch_hash == batch_hash,
            None => false,
        }
    }

    /// Retrieve stored settlement proof metadata for a batch_id.
    pub fn get_settlement(env: Env, batch_id: String) -> Option<SettlementProof> {
        let batch_key = DataKey::Batch(batch_id);
        env.storage().persistent().get(&batch_key)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};

    #[test]
    fn test_record_and_verify_settlement() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| li.timestamp = 1_700_000_000);

        let contract_id = env.register(SettlementProofContract, ());
        let client = SettlementProofContractClient::new(&env, &contract_id);

        let admin = Address::generate(&env);
        client.initialize(&admin);

        let batch_id = String::from_str(&env, "BATCH-123");
        let batch_hash = String::from_str(
            &env,
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );

        let proof = client.record_settlement(&admin, &batch_id, &batch_hash);
        assert_eq!(proof.batch_id, batch_id);
        assert_eq!(proof.batch_hash, batch_hash);
        assert_eq!(proof.submitter, admin);
        assert_eq!(proof.timestamp, 1_700_000_000);

        assert!(client.verify_settlement(&batch_id, &batch_hash));
        assert!(!client.verify_settlement(
            &batch_id,
            &String::from_str(
                &env,
                "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            )
        ));
        assert!(!client.verify_settlement(&String::from_str(&env, "MISSING"), &batch_hash));

        let fetched = client.get_settlement(&batch_id).unwrap();
        assert_eq!(fetched, proof);
    }

    #[test]
    fn test_prevents_duplicate_batch_and_unauthorized_caller() {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register(SettlementProofContract, ());
        let client = SettlementProofContractClient::new(&env, &contract_id);

        let admin = Address::generate(&env);
        let stranger = Address::generate(&env);
        let authorized = Address::generate(&env);

        client.initialize(&admin);

        let batch_id = String::from_str(&env, "BATCH-DUP-1");
        let batch_hash = String::from_str(&env, "hash_1");

        // Stranger rejected
        let err = client
            .try_record_settlement(&stranger, &batch_id, &batch_hash)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, ContractError::Unauthorized);

        // Authorized submitter allowed
        client.set_submitter(&admin, &authorized, &true);
        client.record_settlement(&authorized, &batch_id, &batch_hash);

        // Duplicate batch rejected
        let dup_err = client
            .try_record_settlement(&admin, &batch_id, &batch_hash)
            .unwrap_err()
            .unwrap();
        assert_eq!(dup_err, ContractError::AlreadyExists);
    }
}
