import hashlib

from workers import Response, WorkerEntrypoint


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        text = "Hello from Myflare"
        return Response.json({
            "ok": True,
            "runtime": "Python on Pyodide",
            "text": text,
            "sha256": hashlib.sha256(text.encode()).hexdigest(),
        })
