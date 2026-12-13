// Tool name mapping to handle LLM-generated names vs actual MCP tool names
export const toolNameMap: Record<string, string> = {
  // Common mappings
  'CountTracks': 'get_track_count',
  'InsertTrack': 'insert_track',
  'MuteTrack': 'set_track_mute',
  'UnmuteTrack': 'set_track_mute',
  'SoloTrack': 'set_track_solo',
  'UnsoloTrack': 'set_track_solo',
  'AddFX': 'track_fx_add_by_name',
  'RemoveFX': 'track_fx_delete',
  'GetTrackName': 'get_track_name',
  'SetTrackName': 'set_track_name',
  'GetTrackVolume': 'get_track_volume',
  'SetTrackVolume': 'set_track_volume',
  'GetTrackPan': 'get_track_pan',
  'SetTrackPan': 'set_track_pan',
  'Play': 'transport_play',
  'Stop': 'transport_stop',
  'Pause': 'transport_pause',
  'Record': 'transport_record',
  'GetTempo': 'get_tempo',
  'SetTempo': 'set_tempo',
  'GetProjectName': 'get_project_name',
  'SaveProject': 'save_project',
  'UndoAction': 'undo',
  'RedoAction': 'redo',
  // Handle MCP server tool name variants
  'get_set_media_track_info__string': 'set_track_name',
  'GetSetMediaTrackInfo_String': 'set_track_name',
};

// Function to normalize tool names
export function normalizeToolName(name: string): string {
  // First check direct mapping
  if (toolNameMap[name]) {
    return toolNameMap[name];
  }
  
  // Convert CamelCase to snake_case if not in map
  const snakeCase = name
    .replace(/([A-Z])/g, '_$1')
    .toLowerCase()
    .replace(/^_/, '');
  
  return snakeCase;
}

// Function to map command from LLM to MCP format
export function mapCommand(command: { method: string; params: any }): { method: string; params: any } {
  return {
    method: normalizeToolName(command.method),
    params: command.params || {}
  };
}