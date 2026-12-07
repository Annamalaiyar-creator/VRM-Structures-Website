// Startup file for iisnode / Plesk Node.js on Windows, which load the app with require().
// It only hands over to the ES module server.
import("./server.mjs").catch((err) => {
  console.error(err);
  process.exit(1);
});
