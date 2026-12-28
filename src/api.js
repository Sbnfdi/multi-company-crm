export async function readJsonResponse(response) {
  const contentType=response.headers.get('content-type')||'';
  if(!contentType.toLowerCase().includes('application/json')) {
    // An HTML page here means the serverless function itself failed
    // (timeout/crash) before the API could answer — not an app error.
    throw new Error(`The server did not answer properly (status ${response.status}). Please try again in a moment.`);
  }
  return response.json();
}
