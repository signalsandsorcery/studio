/**
 * The loops panel's plugin id: by convention the owner of every v1 `sample_tracks` row (that table has no plugin_id
 * column; panel-bus-route.ts), and of the loop tracks it creates on core (`meta['app.owner']`). Pure, no imports, so
 * the copy converter (whose import-graph lint keeps it off the DB and the engine) and the migration repair can name it.
 */
export const LOOPS_PLUGIN_ID = '@signalsandsorcery/loops';
