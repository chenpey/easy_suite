package drive

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// deleteSite is one place in the code base that can issue an HTTP DELETE.
type deleteSite struct {
	file     string
	function string
	detail   string
}

// TestNoFilesDeleteStatic guards the zero-files.delete invariant with an AST
// scan of every non-test Go file in the repository: the only HTTP DELETE in
// gsync may be the resumable session abort, which targets the session URI.
func TestNoFilesDeleteStatic(t *testing.T) {
	root := repoRoot(t)
	sites := findDeleteSites(t, root)
	if len(sites) != 1 {
		t.Fatalf("found %d DELETE call sites, want exactly 1 (resumable session abort): %+v", len(sites), sites)
	}
	site := sites[0]
	if filepath.ToSlash(site.file) != "internal/drive/client.go" {
		t.Fatalf("DELETE call site in %q, want internal/drive/client.go", site.file)
	}
	if site.function != "AbortUploadSession" {
		t.Fatalf("DELETE call site in function %q, want AbortUploadSession", site.function)
	}
	if !strings.Contains(site.detail, "sessionURI") {
		t.Fatalf("DELETE request URL = %q, want the resumable session URI parameter", site.detail)
	}
}

// TestDeleteNeverTargetsFilesResource proves at AST level that the single DELETE
// site cannot address a /drive/v3/files/{fileId} resource.
func TestDeleteNeverTargetsFilesResource(t *testing.T) {
	root := repoRoot(t)
	for _, path := range goSourceFiles(t, root) {
		fset := token.NewFileSet()
		parsed, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		for _, decl := range parsed.Decls {
			funcDecl, ok := decl.(*ast.FuncDecl)
			if !ok || funcDecl.Body == nil {
				continue
			}
			if !containsDeleteRequest(funcDecl.Body) {
				continue
			}
			if builder := fileURLBuilder(funcDecl.Body); builder != "" {
				t.Fatalf("%s:%s issues an HTTP DELETE after building a file URL with %s",
					path, funcDecl.Name.Name, builder)
			}
		}
	}
}

// containsDeleteRequest reports whether a function body constructs a DELETE.
func containsDeleteRequest(body *ast.BlockStmt) bool {
	found := false
	ast.Inspect(body, func(node ast.Node) bool {
		switch typed := node.(type) {
		case *ast.KeyValueExpr:
			if key, ok := typed.Key.(*ast.Ident); ok && key.Name == "method" && isDeleteExpr(typed.Value) {
				found = true
			}
		case *ast.CallExpr:
			if isRequestConstructor(typed.Fun) && len(typed.Args) >= 2 && isDeleteExpr(typed.Args[1]) {
				found = true
			}
		}
		return true
	})
	return found
}

// fileURLBuilder returns the name of a file-resource URL builder used in body,
// or an empty string when the function never builds a /drive/v3/files URL.
func fileURLBuilder(body *ast.BlockStmt) string {
	var builder string
	ast.Inspect(body, func(node ast.Node) bool {
		call, ok := node.(*ast.CallExpr)
		if !ok {
			return true
		}
		switch typed := call.Fun.(type) {
		case *ast.SelectorExpr:
			if isFileURLBuilderName(typed.Sel.Name) {
				builder = typed.Sel.Name
			}
		case *ast.Ident:
			if isFileURLBuilderName(typed.Name) {
				builder = typed.Name
			}
		}
		return true
	})
	return builder
}

// isFileURLBuilderName reports whether name builds a /drive/v3/files URL.
func isFileURLBuilderName(name string) bool {
	switch name {
	case "fileURL", "filesURL", "uploadFileURL", "uploadFilesURL":
		return true
	default:
		return false
	}
}

// TestNoStateDependency asserts the DAG contract: internal/drive never imports
// internal/state.
func TestNoStateDependency(t *testing.T) {
	root := repoRoot(t)
	const forbidden = "github.com/chenpey/easy_suite/easygsync/internal/state"
	entries, err := os.ReadDir(filepath.Join(root, "internal", "drive"))
	if err != nil {
		t.Fatalf("read internal/drive: %v", err)
	}
	fset := token.NewFileSet()
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".go") {
			continue
		}
		path := filepath.Join(root, "internal", "drive", entry.Name())
		parsed, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		for _, imported := range parsed.Imports {
			importPath, err := strconv.Unquote(imported.Path.Value)
			if err != nil {
				t.Fatalf("unquote import in %s: %v", path, err)
			}
			if importPath == forbidden {
				t.Fatalf("%s imports %s, violating the drive layer DAG", path, forbidden)
			}
		}
	}
}

// repoRoot resolves the module root from the package directory.
func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	return root
}

// findDeleteSites walks every non-test Go file and reports HTTP DELETE usage:
// a request constructed with the DELETE method, either through a "method" field
// of a request literal or through an http.NewRequest* argument.
func findDeleteSites(t *testing.T, root string) []deleteSite {
	t.Helper()
	var sites []deleteSite
	for _, path := range goSourceFiles(t, root) {
		fset := token.NewFileSet()
		parsed, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			t.Fatalf("relativise %s: %v", path, err)
		}
		for _, decl := range parsed.Decls {
			funcDecl, ok := decl.(*ast.FuncDecl)
			if !ok || funcDecl.Body == nil {
				continue
			}
			site := deleteSite{
				file:     relative,
				function: funcDecl.Name.Name,
				detail:   requestURLArguments(funcDecl.Body),
			}
			ast.Inspect(funcDecl.Body, func(node ast.Node) bool {
				switch typed := node.(type) {
				case *ast.KeyValueExpr:
					if key, ok := typed.Key.(*ast.Ident); ok && key.Name == "method" && isDeleteExpr(typed.Value) {
						sites = append(sites, site)
					}
				case *ast.CallExpr:
					if isRequestConstructor(typed.Fun) && len(typed.Args) >= 2 && isDeleteExpr(typed.Args[1]) {
						sites = append(sites, site)
					}
				}
				return true
			})
		}
	}
	return sites
}

// isDeleteExpr reports whether an expression spells the DELETE method.
func isDeleteExpr(expr ast.Expr) bool {
	switch typed := expr.(type) {
	case *ast.SelectorExpr:
		return typed.Sel.Name == "MethodDelete"
	case *ast.BasicLit:
		return typed.Kind == token.STRING && isDeleteLiteral(typed.Value)
	}
	return false
}

// isRequestConstructor reports whether fn builds an http.Request.
func isRequestConstructor(fn ast.Expr) bool {
	switch typed := fn.(type) {
	case *ast.SelectorExpr:
		return strings.HasPrefix(typed.Sel.Name, "NewRequest")
	case *ast.Ident:
		return strings.HasPrefix(typed.Name, "newRequest") || strings.HasPrefix(typed.Name, "NewRequest")
	}
	return false
}

// requestURLArguments summarises the URL expressions of a function so the guard
// can prove a DELETE targets the resumable session URI.
func requestURLArguments(body *ast.BlockStmt) string {
	var names []string
	ast.Inspect(body, func(node ast.Node) bool {
		keyValue, ok := node.(*ast.KeyValueExpr)
		if !ok {
			return true
		}
		key, ok := keyValue.Key.(*ast.Ident)
		if !ok || key.Name != "url" {
			return true
		}
		ast.Inspect(keyValue.Value, func(inner ast.Node) bool {
			if ident, ok := inner.(*ast.Ident); ok {
				names = append(names, ident.Name)
			}
			return true
		})
		return true
	})
	return strings.Join(names, ",")
}

// isDeleteLiteral reports whether an AST string literal spells DELETE.
func isDeleteLiteral(value string) bool {
	unquoted, err := strconv.Unquote(value)
	if err != nil {
		return false
	}
	return strings.EqualFold(unquoted, "DELETE")
}

// goSourceFiles lists every non-test Go file below root.
func goSourceFiles(t *testing.T, root string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		name := entry.Name()
		if entry.IsDir() {
			if name == ".git" || name == "vendor" || name == "testdata" || name == "dist" {
				return fs.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		files = append(files, path)
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
	return files
}
