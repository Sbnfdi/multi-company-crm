export async function readJsonResponse(response) {
  const contentType=response.headers.get('content-type')||'';
  if(!contentType.toLowerCase().includes('application/json')) {
    throw new Error('This deployment returned a web page instead of API JSON. Redeploy the Vercel API fix and check the deployment logs.');
  }
  return response.json();
}
