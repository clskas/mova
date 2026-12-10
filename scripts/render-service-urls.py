"""Bascule les adresses entre services SENGA (backends Render) : réseau privé ou adresses publiques.

Réseau privé (par défaut depuis 2026-12) : http://mova-<service>:10000 — même région (Francfort),
pas de bande passante publique facturée. Retour arrière : mode "public", puis --deploy.

  RENDER_API_KEY=… python scripts/render-service-urls.py <staging|production> <private|public|show> [gateway auth …] [--deploy]

Ne touche que les clés *_SERVICE_URL ; n'affiche jamais de secret.
"""
import json, os, sys, time, urllib.request, urllib.error

API = "https://api.render.com/v1"
KEY = os.environ["RENDER_API_KEY"]
SVCS = ["auth", "ride", "payment", "driver", "notification", "admin"]
ALL = ["gateway"] + SVCS


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method, headers={
        "Authorization": "Bearer " + KEY, "Accept": "application/json", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:300]


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    deploy = "--deploy" in sys.argv
    env, mode, only = args[0], args[1], args[2:]
    prefix = "mova-stg-" if env == "staging" else "mova-"
    cfg = json.load(open("config/render-services.staging.json" if env == "staging" else "config/render-services.json"))
    ids = {k: v["id"] for k, v in cfg["services"].items()}
    names = {"gateway": "gateway", "auth": "auth", "ride": "ride", "payment": "payment",
             "driver": "driver", "notification": "notification", "admin": "admin"}
    targets = only or ALL

    def url(svc):
        if mode == "private":
            return f"http://{prefix}{svc}:10000"
        return f"https://{prefix}{svc}.onrender.com"

    for t in targets:
        sid = ids.get(f"mova-{names[t]}") or ids.get(t)
        st, s = call("GET", f"/services/{sid}")
        name = s["name"]
        if name != f"{prefix}{t}":
            sys.exit(f"refuse: {sid} is {name}, expected {prefix}{t}")
        st, evs = call("GET", f"/services/{sid}/env-vars?limit=100")
        cur = {e["envVar"]["key"]: e["envVar"]["value"] for e in evs if e["envVar"]["key"].endswith("_SERVICE_URL")}
        print(f"== {name}")
        for k, v in sorted(cur.items()):
            print(f"   now {k}={v}")
        if mode == "show":
            continue
        for svc in SVCS:
            k = f"{svc.upper()}_SERVICE_URL"
            want = url(svc)
            if cur.get(k) == want:
                continue
            code, _ = call("PUT", f"/services/{sid}/env-vars/{k}", {"value": want})
            print(f"   set {k}={want} -> HTTP {code}")
            if code >= 300:
                sys.exit("env update failed")
        if deploy:
            st, deps = call("GET", f"/services/{sid}/deploys?limit=10")
            live = [d["deploy"] for d in deps if d["deploy"]["status"] == "live"][0]
            commit = live["commit"]["id"]
            code, dep = call("POST", f"/services/{sid}/deploys", {"commitId": commit, "clearCache": "do_not_clear"})
            print(f"   deploy {commit[:8]} -> HTTP {code}")
            if code >= 300:
                sys.exit("deploy failed to start")
            did = dep["id"]
            for _ in range(90):
                time.sleep(10)
                _, d = call("GET", f"/services/{sid}/deploys/{did}")
                stt = d["status"]
                if stt == "live":
                    print(f"   {name} live")
                    break
                if stt in ("build_failed", "update_failed", "canceled", "deactivated", "pre_deploy_failed"):
                    sys.exit(f"{name} deploy {stt}")
            else:
                sys.exit(f"{name} deploy timeout")


main()
