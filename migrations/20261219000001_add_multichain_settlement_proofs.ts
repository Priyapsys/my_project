import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  const hasSelectedNetwork = await knex.schema.hasColumn('settlement_batches', 'selected_network');
  if (!hasSelectedNetwork) {
    await knex.schema.alterTable('settlement_batches', (table) => {
      table.string('selected_network', 20).notNullable().defaultTo('solana');
      table.text('error_details').nullable();
    });
  }

  const hasProofsTable = await knex.schema.hasTable('settlement_proofs');
  if (!hasProofsTable) {
    await knex.schema.createTable('settlement_proofs', (table) => {
      table.string('id', 64).primary();
      table.string('batch_id', 100).notNullable();
      table.string('chain', 20).notNullable(); // 'solana' | 'stellar'
      table.string('network', 40).notNullable(); // e.g. 'devnet', 'testnet'
      table.string('tx_hash', 128).nullable();
      table.text('explorer_url').nullable();
      table.string('status', 20).notNullable().defaultTo('submitted'); // 'submitted' | 'pending' | 'confirmed' | 'failed'
      table.text('error_details').nullable();
      table.timestamp('submitted_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('confirmed_at', { useTz: true }).nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.unique(['batch_id', 'chain']);
      table.index(['batch_id'], 'idx_settlement_proofs_batch_id');
      table.index(['status'], 'idx_settlement_proofs_status');
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('settlement_proofs');
  const hasSelectedNetwork = await knex.schema.hasColumn('settlement_batches', 'selected_network');
  if (hasSelectedNetwork) {
    await knex.schema.alterTable('settlement_batches', (table) => {
      table.dropColumn('selected_network');
      table.dropColumn('error_details');
    });
  }
}
