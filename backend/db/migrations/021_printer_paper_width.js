/**
 * Per-printer paper width.
 *
 * Receipts are rendered as ESC/POS text before they reach the driver, so the
 * column count has to be decided per device: 80mm units fit 48 columns,
 * 58mm units only 32. Storing the width on the printer lets the dispatcher
 * reflow tickets for smaller paper without touching existing print_jobs.
 */

exports.up = async function (knex) {
  await knex.raw(`
    ALTER TABLE printers
      ADD COLUMN paper_width SMALLINT NOT NULL DEFAULT 80;
  `);
  await knex.raw(`
    ALTER TABLE printers
      ADD CONSTRAINT printers_paper_width_check CHECK (paper_width IN (58, 80));
  `);
};

exports.down = async function (knex) {
  await knex.raw(`
    ALTER TABLE printers DROP CONSTRAINT IF EXISTS printers_paper_width_check;
  `);
  await knex.raw(`
    ALTER TABLE printers DROP COLUMN IF EXISTS paper_width;
  `);
};
