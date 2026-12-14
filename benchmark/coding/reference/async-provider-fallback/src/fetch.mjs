export async function loadRecords(readPrimary, readBackup) {
  try {
    return await readPrimary();
  } catch (error) {
    if (error?.code !== "E_TEMPORARY") throw error;
    return readBackup();
  }
}
