"""Static Python graph worker. Never imports or executes project source."""
import ast
import json
import os
import sys
import threading
import tokenize
from pathlib import Path

SCOPE = "python:."
IGNORED = {".git", ".venv", "venv", "env", "node_modules", "__pycache__", "build", "dist", ".tox", ".mypy_cache", ".pytest_cache", "site-packages", "bin", "obj"}
lock = threading.Lock()
cancelled = threading.Event()


def send(kind, request=None, **values):
    data = {"version": 1, "type": kind, **values}
    if request:
        data.update(request_id=request["request_id"], project_id=request["project_id"])
    with lock:
        print(json.dumps(data, ensure_ascii=True), flush=True)


def check():
    if cancelled.is_set():
        raise InterruptedError("Analysis cancelled")


def files_for(root):
    if root.is_file():
        return [root] if root.suffix.lower() == ".py" else []
    files = []
    for base, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d not in IGNORED and not d.endswith(".egg-info"))
        files.extend(Path(base) / name for name in sorted(names) if name.endswith(".py"))
    return files


def index(request):
    root = Path(request["root_path"]).resolve()
    base = root if root.is_dir() else root.parent
    files = files_for(root)
    send("progress", request, stage="python", detail="Parsing Python source")
    modules, records, classes = {}, {}, {}
    for file in files:
        check()
        with tokenize.open(file) as stream:
            source = stream.read()
        tree = ast.parse(source, filename=str(file), type_comments=True)
        rel = file.relative_to(base).with_suffix("")
        parts = list(rel.parts)
        if parts[-1] == "__init__":
            parts.pop()
        module = ".".join(parts) or "__init__"
        if module in modules: raise ValueError(f"Ambiguous Python module {module}: {modules[module]['file']} and {file}")
        modules[module] = {"file": file, "source": source, "lines": source.splitlines(), "tree": tree, "imports": {}, "shadowed": set()}

    def location(info, node, name_only=False):
        def col(line, byte):
            text = info["lines"][line - 1].encode("utf-8")[:byte].decode("utf-8")
            return len(text.encode("utf-16-le")) // 2 + 1
        return {"file_path": str(info["file"]), "start_line": node.lineno, "start_column": col(node.lineno, node.col_offset),
                "end_line": node.end_lineno, "end_column": col(node.end_lineno, node.end_col_offset)}

    def declare(module, body, parents=()):
        info = modules[module]
        for item in body:
            if isinstance(item, ast.ClassDef):
                key = ".".join((module, *parents, item.name))
                classes[key] = (module, item)
                declare(module, item.body, (*parents, item.name))
            elif isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                key = ".".join((module, *parents, item.name))
                ident = "python:" + key
                # Duplicate definitions have runtime-dependent binding; keep only the last declaration.
                records[key] = {"id": ident, "module": module, "ast": item, "parents": parents}
                declare(module, item.body, (*parents, item.name))
    for module, info in modules.items():
        declare(module, info["tree"].body)
        class ModuleWrites(ast.NodeVisitor):
            def visit_FunctionDef(self, node): pass
            visit_AsyncFunctionDef = visit_FunctionDef
            def visit_ClassDef(self, node): pass
            def visit_Name(self, node):
                if isinstance(node.ctx, (ast.Store, ast.Del)): info["shadowed"].add(node.id)
        ModuleWrites().visit(info["tree"])
        for node in info["tree"].body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    info["imports"][alias.asname or alias.name.split(".")[0]] = alias.name if alias.asname else alias.name.split(".")[0]
            elif isinstance(node, ast.ImportFrom):
                package = module.split(".") if info["file"].name == "__init__.py" else module.split(".")[:-1]
                if node.level:
                    package = package[:max(0, len(package) - node.level + 1)]
                    prefix = ".".join(package + ([node.module] if node.module else []))
                else:
                    prefix = node.module or ""
                for alias in node.names:
                    if alias.name != "*": info["imports"][alias.asname or alias.name] = ".".join(filter(None, (prefix, alias.name)))

    # Represent module execution as one navigable entry point when it contains statements.
    for module, info in modules.items():
        body = info["tree"].body
        executable = [n for n in body if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Import, ast.ImportFrom))
                      and not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant) and isinstance(n.value.value, str))]
        if executable:
            decl = ast.FunctionDef(name="<module>", args=ast.arguments(posonlyargs=[], args=[], kwonlyargs=[], kw_defaults=[], defaults=[]),
                                   body=body, decorator_list=[], lineno=1, col_offset=0,
                                   end_lineno=len(info["lines"]), end_col_offset=len(info["lines"][-1].encode("utf-8")))
            records[module + ".<module>"] = {"id": "python:" + module + ":entry-point", "module": module, "ast": decl, "parents": (), "entry": True}

    def resolve_name(expr, module, parents, bindings):
        if isinstance(expr, ast.Name):
            if expr.id in bindings: return bindings[expr.id]
            if expr.id in modules[module]["shadowed"]: return None
            if expr.id in modules[module]["imports"]: return modules[module]["imports"][expr.id]
            for size in range(len(parents), -1, -1):
                key = ".".join((module, *parents[:size], expr.id))
                if key in records or key in classes or key in modules: return key
        if isinstance(expr, ast.Attribute):
            parent = resolve_name(expr.value, module, parents, bindings)
            if parent: return parent + "." + expr.attr
        return None

    nodes, edges = [], set()
    for class_name, (module, declaration) in classes.items():
        parents = tuple(class_name.split(".")[len(module.split(".")):-1])
        for base in declaration.bases:
            base_name = resolve_name(base, module, parents, {})
            if base_name not in classes: continue
            for key, child in records.items():
                if key.rsplit(".", 1)[0] != class_name: continue
                inherited = base_name + "." + child["ast"].name
                if inherited in records:
                    edges.add((records[inherited]["id"], child["id"], "implements"))
    for key, record in records.items():
        check()
        module, decl, parents = record["module"], record["ast"], record["parents"]
        info = modules[module]
        # Include decorators in the editable declaration range.
        first = min([decl, *decl.decorator_list], key=lambda n: (n.lineno, n.col_offset))
        loc = location(info, decl)
        loc["start_line"] = first.lineno
        loc["start_column"] = location(info, first)["start_column"]
        if first is not decl: loc["start_column"] -= 1  # include @
        lines = info["source"].splitlines(keepends=True)
        start = sum(len(x) for x in lines[:loc["start_line"] - 1]) + len(lines[loc["start_line"] - 1].encode("utf-16-le")[:(loc["start_column"] - 1)*2].decode("utf-16-le"))
        end = sum(len(x) for x in lines[:decl.end_lineno - 1]) + len(lines[decl.end_lineno - 1].encode("utf-8")[:decl.end_col_offset].decode("utf-8"))
        args = ast.unparse(decl.args)
        signature = f"{decl.name}({args})"
        containing = ".".join((module, *parents))
        references, tokens, bindings, binding_lines = [], [], {}, {}
        for argument in decl.args.posonlyargs + decl.args.args + decl.args.kwonlyargs:
            bindings[argument.arg] = None
            token = location(info, argument)
            token.pop("file_path")
            token["end_line"] = token["start_line"]
            token["end_column"] = token["start_column"] + len(argument.arg.encode("utf-16-le")) // 2
            tokens.append({**token, "kind": "parameter"})
        if decl.args.vararg: bindings[decl.args.vararg.arg] = None
        if decl.args.kwarg: bindings[decl.args.kwarg.arg] = None
        if parents and ".".join((module, *parents)) in classes:
            first_arg = (decl.args.posonlyargs + decl.args.args)
            if first_arg and first_arg[0].arg in ("self", "cls"): bindings[first_arg[0].arg] = ".".join((module, *parents))
        # Any reassignment invalidates inference; this avoids inventing dynamic targets.
        assigned, stores = {}, set()
        class Visitor(ast.NodeVisitor):
            def visit_FunctionDef(self, node):
                if node is decl:
                    for stmt in node.body: self.visit(stmt)
            visit_AsyncFunctionDef = visit_FunctionDef
            def visit_ClassDef(self, node): pass
            def visit_Lambda(self, node): pass
            def visit_Name(self, node):
                if isinstance(node.ctx, (ast.Store, ast.Del)): stores.add(node.id)
            def visit_Assign(self, node):
                for target in node.targets:
                    if isinstance(target, ast.Name): assigned.setdefault(target.id, []).append(node.value)
                self.generic_visit(node)
            def visit_AnnAssign(self, node):
                if isinstance(node.target, ast.Name): assigned.setdefault(node.target.id, []).append(node.value)
                self.generic_visit(node)
        visitor = Visitor(); visitor.visit(decl)
        direct_values = {id(stmt.value) for stmt in decl.body if isinstance(stmt, (ast.Assign, ast.AnnAssign)) and stmt.value is not None}
        for name in stores: bindings[name] = None
        for name, values in assigned.items():
            if len(values) != 1 or values[0] is None or id(values[0]) not in direct_values:
                bindings[name] = None; continue
            value = values[0]
            target = resolve_name(value.func if isinstance(value, ast.Call) else value, module, parents, bindings)
            bindings[name] = target if not isinstance(value, ast.Call) or target in classes else None
            binding_lines[name] = value.lineno
        class Calls(ast.NodeVisitor):
            def visit_FunctionDef(self, node):
                if node is decl:
                    for stmt in node.body: self.visit(stmt)
            visit_AsyncFunctionDef = visit_FunctionDef
            def visit_ClassDef(self, node): pass
            def visit_Lambda(self, node): pass
            def visit_Call(self, node):
                visible = {name: value if binding_lines.get(name, 0) < node.lineno else None for name, value in bindings.items()}
                target = resolve_name(node.func, module, parents, visible)
                if target in classes: target += ".__init__"
                if target in records:
                    target_id = records[target]["id"]
                    edges.add((record["id"], target_id, "calls"))
                    span = location(info, node.func)
                    if isinstance(node.func, ast.Attribute):
                        span["start_line"] = span["end_line"]
                        span["start_column"] = span["end_column"] - len(node.func.attr.encode("utf-16-le")) // 2
                    span.pop("file_path")
                    references.append({**span, "target_id": target_id})
                    tokens.append({**span, "kind": "method"})
                self.generic_visit(node)
        Calls().visit(decl)
        flow = {"version": 1, "status": "available", "nodes": [], "edges": [], "loops": [], "regions": []}
        unsupported = (ast.Try, getattr(ast, "TryStar", ast.Try), ast.With, ast.AsyncWith, ast.Match, ast.Break, ast.Continue, ast.Yield, ast.YieldFrom, ast.Assert)
        class Constructs(ast.NodeVisitor):
            bad = None
            def visit_FunctionDef(self, node):
                if node is decl:
                    for stmt in node.body: self.visit(stmt)
            visit_AsyncFunctionDef = visit_FunctionDef
            def visit_ClassDef(self, node): pass
            def visit_Lambda(self, node): pass
            def generic_visit(self, node):
                if isinstance(node, unsupported): self.bad = type(node).__name__
                else: super().generic_visit(node)
        constructs = Constructs(); constructs.visit(decl)
        if constructs.bad:
            flow.update(status="unsupported", message=f"Execution flow for {constructs.bad} is not supported yet.")
        else:
            def flow_node(kind, label, syntax=None):
                ident = "n" + str(len(flow["nodes"]))
                item = {"id": ident, "kind": kind, "label": label, "calls": []}
                if syntax is not None:
                    item["location"] = location(info, syntax)
                    for ref in references:
                        if syntax.lineno <= ref["start_line"] <= syntax.end_lineno:
                            item["calls"].append({"label": records_by_id[ref["target_id"]], "target_id": ref["target_id"]})
                flow["nodes"].append(item)
                return ident
            def link(source, target, kind="next"):
                flow["edges"].append({"id": "e" + str(len(flow["edges"])), "source": source, "target": target,
                                      "kind": kind, "label": "" if kind == "next" else kind})
            records_by_id = {value["id"]: value["ast"].name for value in records.values()}
            entry = flow_node("entry", "Entry"); exit_node = flow_node("exit", "Exit")
            def sequence(stmts, incoming):
                for stmt in stmts:
                    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Import, ast.ImportFrom)): continue
                    if isinstance(stmt, (ast.If, ast.While, ast.For, ast.AsyncFor)):
                        condition = stmt.test if isinstance(stmt, (ast.If, ast.While)) else stmt.iter
                        is_loop = not isinstance(stmt, ast.If)
                        node = flow_node("loop" if is_loop else "condition", ast.unparse(condition), condition)
                        for source, kind in incoming: link(source, node, kind)
                        yes = sequence(stmt.body, [(node, "true")])
                        if is_loop:
                            for source, kind in yes: link(source, node, kind)
                            incoming = sequence(stmt.orelse, [(node, "false")]) if stmt.orelse else [(node, "false")]
                            loc_loop = location(info, stmt)
                            members = [item["id"] for item in flow["nodes"] if item.get("location") and loc_loop["start_line"] <= item["location"]["start_line"] <= loc_loop["end_line"]]
                            loop_id = "loop:" + str(stmt.lineno) + ":" + str(stmt.col_offset)
                            flow["loops"].append({"id": loop_id, "code": ast.get_source_segment(info["source"], stmt) or "", "location": loc_loop, "node_ids": members})
                            flow["regions"].append({"id": loop_id, "kind": "loop", "label": "Loop", "location": loc_loop, "node_ids": members})
                        else:
                            no = sequence(stmt.orelse, [(node, "false")]) if stmt.orelse else [(node, "false")]
                            incoming = yes + no
                    else:
                        kind = "return" if isinstance(stmt, ast.Return) else "throw" if isinstance(stmt, ast.Raise) else "statements"
                        node = flow_node(kind, ast.get_source_segment(info["source"], stmt) or ast.unparse(stmt), stmt)
                        for source, edge_kind in incoming: link(source, node, edge_kind)
                        if kind in ("return", "throw"):
                            link(node, exit_node); incoming = []
                        else: incoming = [(node, "next")]
                return incoming
            for source, kind in sequence(decl.body, [(entry, "next")]): link(source, exit_node, kind)
            if len(flow["nodes"]) > 1500 or len(json.dumps(flow).encode()) > 384 * 1024:
                flow = {"version": 1, "status": "unsupported", "message": "Execution flow is too large to display.", "nodes": [], "edges": [], "loops": [], "regions": []}
        nodes.append({"id": record["id"], "kind": "entry_point" if record.get("entry") else "method", "language": "python", "name": decl.name,
            "arguments": f"({args})", "signature": signature, "display_name": f"{containing}.{signature}",
            "fully_qualified_name": key, "containing_type": containing, "file_path": str(info["file"]),
            "location": loc, "source_text": info["source"][start:end],
            "editor_metadata": {"version": 1, "tokens": tokens, "references": references}, "execution_flow": flow})
    send("index_started", request, affected_scopes=[SCOPE], all_scopes=[SCOPE], watch_roots=[str(base)])
    def batches(kind, items):
        batch, size = [], 0
        for item in items:
            check()
            n = len(json.dumps(item, ensure_ascii=True).encode())
            if n > 1024 * 1024: raise ValueError("An index record exceeds the protocol size limit")
            if batch and (len(batch) >= 250 or size + n > 1000 * 1024):
                send(kind, request, scope_key=SCOPE, items=batch); batch, size = [], 0
            batch.append(item); size += n
        if batch: send(kind, request, scope_key=SCOPE, items=batch)
    batches("node_batch", nodes)
    batches("edge_batch", [{"source": a, "target": b, "kind": k} for a, b, k in sorted(edges)])
    send("index_complete", request, change_seq=request["change_seq"], nodes=len(nodes), edges=len(edges))


def run(request):
    try: index(request)
    except InterruptedError as error: send("error", request, code="cancelled", message=str(error))
    except Exception as error: send("error", request, code="index_failed", message=str(error))


send("ready", sdk=sys.version.split()[0], framework="python")
thread = None
for line in sys.stdin:
    try:
        request = json.loads(line)
        if request.get("type") == "index":
            if thread and thread.is_alive():
                send("error", request, code="busy", message="Worker is busy")
            else:
                cancelled.clear(); thread = threading.Thread(target=run, args=(request,), daemon=True); thread.start()
        elif request.get("type") == "cancel": cancelled.set()
        elif request.get("type") == "shutdown":
            cancelled.set()
            if thread: thread.join()
            break
    except Exception as error:
        send("error", code="invalid_request", message=str(error))
