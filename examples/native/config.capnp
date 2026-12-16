using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "lab", worker = (
      modules = [(name = "index.js", esModule = embed "dist/index.js")],
      compatibilityDate = "2026-01-01",
      bindings = [
        (name = "LOADER", workerLoader = ()),
        (name = "PYTHON", service = "python"),
      ],
    )),
    (name = "python", worker = (
      modules = [(name = "entry.py", pythonModule = embed "entry.py")],
      compatibilityDate = "2026-01-01",
      compatibilityFlags = ["python_workers"],
    )),
  ],
  sockets = [(name = "http", http = (), service = "lab")],
);
