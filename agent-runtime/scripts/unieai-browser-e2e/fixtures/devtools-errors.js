// Problems on load: two identical console errors, an uncaught exception, an
// unhandled rejection, a 500 and a request whose connection is dropped.
function report(name) {
  console.error("Widget failed: %s", name);
}
report("boom");
report("boom");
console.log("just a log line");
fetch("/devtools-api/500").catch(() => {});
fetch("/devtools-api/drop").catch(() => {});
Promise.reject(new Error("rejected on purpose"));
setTimeout(function explode() {
  throw new TypeError("thrown on purpose");
}, 0);

function noisy() {
  console.error("Clicked the noisy button");
}
