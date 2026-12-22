#include <node_api.h>
#include <sqlite3.h>

#include <cmath>
#include <cstdint>
#include <cstring>
#include <string>
#include <unordered_set>
#include <vector>

namespace {

constexpr int64_t kMaxSafeInt = 9007199254740991LL;
constexpr int64_t kMinSafeInt = -9007199254740991LL;

struct StatementHolder;

struct DatabaseHolder {
    sqlite3* db = nullptr;
    bool closed = false;
    std::unordered_set<StatementHolder*> active_statements;
};

struct StatementHolder {
    DatabaseHolder* db_holder = nullptr;
    napi_ref db_js_ref = nullptr;
    sqlite3_stmt* stmt = nullptr;
    bool closed = false;
};

struct StmtResetGuard {
    sqlite3_stmt* stmt;
    ~StmtResetGuard() {
        if (stmt) {
            sqlite3_clear_bindings(stmt);
            sqlite3_reset(stmt);
        }
    }
};

napi_value throw_sqlite_error(napi_env env, sqlite3* db, const char* fallback) {
    const char* msg = (db != nullptr) ? sqlite3_errmsg(db) : fallback;
    napi_throw_error(env, "ERR_SQLITE", msg ? msg : fallback);
    return nullptr;
}

std::string get_utf8_string(napi_env env, napi_value value, bool* ok) {
    napi_valuetype type = napi_undefined;
    if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) {
        *ok = false;
        return {};
    }
    size_t len = 0;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &len) != napi_ok) {
        *ok = false;
        return {};
    }
    std::string out(len, '\0');
    if (len > 0) {
        size_t copied = 0;
        if (napi_get_value_string_utf8(env, value, out.data(), len + 1, &copied) != napi_ok) {
            *ok = false;
            return {};
        }
    }
    *ok = true;
    return out;
}

bool bind_single_param(napi_env env, sqlite3* db, sqlite3_stmt* stmt, int index, napi_value val) {
    napi_valuetype type = napi_undefined;
    if (napi_typeof(env, val, &type) != napi_ok) {
        napi_throw_error(env, nullptr, "Failed to inspect SQLite parameter type");
        return false;
    }

    int rc = SQLITE_OK;
    switch (type) {
        case napi_undefined:
        case napi_null:
            rc = sqlite3_bind_null(stmt, index);
            break;
        case napi_boolean: {
            bool b = false;
            napi_get_value_bool(env, val, &b);
            rc = sqlite3_bind_int(stmt, index, b ? 1 : 0);
            break;
        }
        case napi_number: {
            double d = 0.0;
            napi_get_value_double(env, val, &d);
            if (std::isfinite(d) && std::floor(d) == d &&
                d >= static_cast<double>(kMinSafeInt) &&
                d <= static_cast<double>(kMaxSafeInt)) {
                rc = sqlite3_bind_int64(stmt, index, static_cast<sqlite3_int64>(d));
            } else {
                rc = sqlite3_bind_double(stmt, index, d);
            }
            break;
        }
        case napi_bigint: {
            int64_t i64 = 0;
            bool lossless = false;
            if (napi_get_value_bigint_int64(env, val, &i64, &lossless) != napi_ok || !lossless) {
                napi_throw_range_error(env, nullptr, "BigInt parameter exceeds signed 64-bit SQLite integer range");
                return false;
            }
            rc = sqlite3_bind_int64(stmt, index, static_cast<sqlite3_int64>(i64));
            break;
        }
        case napi_string: {
            bool ok = false;
            const std::string text = get_utf8_string(env, val, &ok);
            if (!ok) {
                napi_throw_error(env, nullptr, "Failed to convert string parameter to UTF-8");
                return false;
            }
            rc = sqlite3_bind_text(stmt, index, text.data(), static_cast<int>(text.size()), SQLITE_TRANSIENT);
            break;
        }
        case napi_object: {
            bool is_buffer = false;
            napi_is_buffer(env, val, &is_buffer);
            if (is_buffer) {
                void* data = nullptr;
                size_t len = 0;
                napi_get_buffer_info(env, val, &data, &len);
                rc = sqlite3_bind_blob64(stmt, index, data ? data : "", static_cast<sqlite3_uint64>(len), SQLITE_TRANSIENT);
                break;
            }
            bool is_typedarray = false;
            napi_is_typedarray(env, val, &is_typedarray);
            if (is_typedarray) {
                napi_typedarray_type ta_type;
                size_t len = 0;
                void* data = nullptr;
                napi_value ab = nullptr;
                size_t offset = 0;
                napi_get_typedarray_info(env, val, &ta_type, &len, &data, &ab, &offset);
                size_t elem_size = 1;
                switch (ta_type) {
                    case napi_int16_array:
                    case napi_uint16_array: elem_size = 2; break;
                    case napi_int32_array:
                    case napi_uint32_array:
                    case napi_float32_array: elem_size = 4; break;
                    case napi_float64_array:
                    case napi_bigint64_array:
                    case napi_biguint64_array: elem_size = 8; break;
                    default: elem_size = 1; break;
                }
                const size_t byte_len = len * elem_size;
                rc = sqlite3_bind_blob64(stmt, index, data ? data : "", static_cast<sqlite3_uint64>(byte_len), SQLITE_TRANSIENT);
                break;
            }
            napi_throw_type_error(env, nullptr, "Unsupported object SQLite parameter");
            return false;
        }
        default:
            napi_throw_type_error(env, nullptr, "Unsupported SQLite parameter type");
            return false;
    }

    if (rc != SQLITE_OK) {
        throw_sqlite_error(env, db, "sqlite3_bind failed");
        return false;
    }
    return true;
}

bool is_plain_named_param_object(napi_env env, napi_value val) {
    napi_valuetype type = napi_undefined;
    if (napi_typeof(env, val, &type) != napi_ok || type != napi_object) return false;
    bool flag = false;
    if (napi_is_array(env, val, &flag) == napi_ok && flag) return false;
    if (napi_is_buffer(env, val, &flag) == napi_ok && flag) return false;
    if (napi_is_typedarray(env, val, &flag) == napi_ok && flag) return false;
    if (napi_is_arraybuffer(env, val, &flag) == napi_ok && flag) return false;
    if (napi_is_dataview(env, val, &flag) == napi_ok && flag) return false;
    return true;
}

bool bind_parameters(napi_env env, sqlite3* db, sqlite3_stmt* stmt, size_t argc, const napi_value* argv) {
    if (argc == 0) return true;

    if (argc == 1) {
        bool is_arr = false;
        if (napi_is_array(env, argv[0], &is_arr) == napi_ok && is_arr) {
            uint32_t len = 0;
            napi_get_array_length(env, argv[0], &len);
            for (uint32_t i = 0; i < len; ++i) {
                napi_value elem = nullptr;
                napi_get_element(env, argv[0], i, &elem);
                if (!bind_single_param(env, db, stmt, static_cast<int>(i + 1), elem)) {
                    return false;
                }
            }
            return true;
        }
        if (is_plain_named_param_object(env, argv[0])) {
            napi_value keys = nullptr;
            if (napi_get_property_names(env, argv[0], &keys) != napi_ok) return false;
            uint32_t len = 0;
            napi_get_array_length(env, keys, &len);
            for (uint32_t i = 0; i < len; ++i) {
                napi_value key_val = nullptr;
                napi_get_element(env, keys, i, &key_val);
                bool ok = false;
                const std::string key = get_utf8_string(env, key_val, &ok);
                if (!ok) continue;

                int idx = sqlite3_bind_parameter_index(stmt, key.c_str());
                if (idx == 0 && !key.empty() && key[0] != '@' && key[0] != ':' && key[0] != '$') {
                    for (const char prefix : {'@', ':', '$'}) {
                        const std::string prefixed = std::string(1, prefix) + key;
                        idx = sqlite3_bind_parameter_index(stmt, prefixed.c_str());
                        if (idx != 0) break;
                    }
                }
                if (idx != 0) {
                    napi_value prop = nullptr;
                    napi_get_property(env, argv[0], key_val, &prop);
                    if (!bind_single_param(env, db, stmt, idx, prop)) {
                        return false;
                    }
                }
            }
            return true;
        }
    }

    for (size_t i = 0; i < argc; ++i) {
        if (!bind_single_param(env, db, stmt, static_cast<int>(i + 1), argv[i])) {
            return false;
        }
    }
    return true;
}

napi_value column_to_js(napi_env env, sqlite3_stmt* stmt, int col) {
    napi_value out = nullptr;
    switch (sqlite3_column_type(stmt, col)) {
        case SQLITE_NULL:
            napi_get_null(env, &out);
            return out;
        case SQLITE_INTEGER: {
            const int64_t val = sqlite3_column_int64(stmt, col);
            if (val >= kMinSafeInt && val <= kMaxSafeInt) {
                napi_create_int64(env, val, &out);
            } else {
                napi_create_bigint_int64(env, val, &out);
            }
            return out;
        }
        case SQLITE_FLOAT:
            napi_create_double(env, sqlite3_column_double(stmt, col), &out);
            return out;
        case SQLITE_TEXT: {
            const auto* text = reinterpret_cast<const char*>(sqlite3_column_text(stmt, col));
            const int bytes = sqlite3_column_bytes(stmt, col);
            napi_create_string_utf8(env, text ? text : "", static_cast<size_t>(bytes), &out);
            return out;
        }
        case SQLITE_BLOB: {
            const void* blob = sqlite3_column_blob(stmt, col);
            const int bytes = sqlite3_column_bytes(stmt, col);
            napi_create_buffer_copy(env, static_cast<size_t>(bytes), blob ? blob : "", nullptr, &out);
            return out;
        }
        default:
            napi_get_undefined(env, &out);
            return out;
    }
}

napi_value row_to_js_object(napi_env env, sqlite3_stmt* stmt) {
    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    const int count = sqlite3_column_count(stmt);
    for (int i = 0; i < count; ++i) {
        const char* name = sqlite3_column_name(stmt, i);
        napi_value val = column_to_js(env, stmt, i);
        napi_set_named_property(env, obj, name ? name : "", val);
    }
    return obj;
}

bool unwrap_stmt(napi_env env, napi_callback_info info, StatementHolder** holder, std::vector<napi_value>* args) {
    size_t argc = 0;
    napi_value self = nullptr;
    napi_get_cb_info(env, info, &argc, nullptr, &self, nullptr);
    args->resize(argc);
    if (argc > 0) {
        napi_get_cb_info(env, info, &argc, args->data(), &self, nullptr);
    }

    StatementHolder* raw = nullptr;
    if (napi_unwrap(env, self, reinterpret_cast<void**>(&raw)) != napi_ok || !raw) {
        napi_throw_error(env, nullptr, "Invalid SQLite statement handle");
        return false;
    }
    if (raw->closed || !raw->stmt || !raw->db_holder || raw->db_holder->closed || !raw->db_holder->db) {
        napi_throw_error(env, nullptr, "Database connection is closed");
        return false;
    }
    *holder = raw;
    return true;
}

napi_value stmt_get(napi_env env, napi_callback_info info) {
    StatementHolder* holder = nullptr;
    std::vector<napi_value> args;
    if (!unwrap_stmt(env, info, &holder, &args)) return nullptr;

    StmtResetGuard guard{holder->stmt};
    if (!bind_parameters(env, holder->db_holder->db, holder->stmt, args.size(), args.data())) {
        return nullptr;
    }

    const int rc = sqlite3_step(holder->stmt);
    if (rc == SQLITE_ROW) {
        return row_to_js_object(env, holder->stmt);
    }
    if (rc == SQLITE_DONE) {
        napi_value undef = nullptr;
        napi_get_undefined(env, &undef);
        return undef;
    }
    return throw_sqlite_error(env, holder->db_holder->db, "sqlite3_step failed in get()");
}

napi_value stmt_all(napi_env env, napi_callback_info info) {
    StatementHolder* holder = nullptr;
    std::vector<napi_value> args;
    if (!unwrap_stmt(env, info, &holder, &args)) return nullptr;

    StmtResetGuard guard{holder->stmt};
    if (!bind_parameters(env, holder->db_holder->db, holder->stmt, args.size(), args.data())) {
        return nullptr;
    }

    napi_value result = nullptr;
    napi_create_array(env, &result);
    uint32_t index = 0;

    while (true) {
        const int rc = sqlite3_step(holder->stmt);
        if (rc == SQLITE_ROW) {
            napi_set_element(env, result, index++, row_to_js_object(env, holder->stmt));
            continue;
        }
        if (rc == SQLITE_DONE) {
            return result;
        }
        return throw_sqlite_error(env, holder->db_holder->db, "sqlite3_step failed in all()");
    }
}

napi_value stmt_run(napi_env env, napi_callback_info info) {
    StatementHolder* holder = nullptr;
    std::vector<napi_value> args;
    if (!unwrap_stmt(env, info, &holder, &args)) return nullptr;

    StmtResetGuard guard{holder->stmt};
    if (!bind_parameters(env, holder->db_holder->db, holder->stmt, args.size(), args.data())) {
        return nullptr;
    }

    int rc = SQLITE_OK;
    do {
        rc = sqlite3_step(holder->stmt);
    } while (rc == SQLITE_ROW);

    if (rc != SQLITE_DONE) {
        return throw_sqlite_error(env, holder->db_holder->db, "sqlite3_step failed in run()");
    }

    napi_value out = nullptr;
    napi_create_object(env, &out);

    napi_value changes_val = nullptr;
    napi_create_int32(env, sqlite3_changes(holder->db_holder->db), &changes_val);
    napi_set_named_property(env, out, "changes", changes_val);

    const int64_t rowid = sqlite3_last_insert_rowid(holder->db_holder->db);
    napi_value rowid_val = nullptr;
    if (rowid >= kMinSafeInt && rowid <= kMaxSafeInt) {
        napi_create_int64(env, rowid, &rowid_val);
    } else {
        napi_create_bigint_int64(env, rowid, &rowid_val);
    }
    napi_set_named_property(env, out, "lastInsertRowid", rowid_val);
    return out;
}

void finalize_statement(napi_env env, void* data, void* /* hint */) {
    auto* holder = static_cast<StatementHolder*>(data);
    if (!holder) return;
    if (holder->stmt) {
        sqlite3_finalize(holder->stmt);
        holder->stmt = nullptr;
    }
    if (holder->db_holder && !holder->db_holder->closed) {
        holder->db_holder->active_statements.erase(holder);
    }
    if (holder->db_js_ref) {
        napi_delete_reference(env, holder->db_js_ref);
        holder->db_js_ref = nullptr;
    }
    delete holder;
}

void finalize_database(napi_env /* env */, void* data, void* /* hint */) {
    auto* holder = static_cast<DatabaseHolder*>(data);
    if (!holder) return;
    if (!holder->closed) {
        holder->closed = true;
        for (StatementHolder* stmt_holder : holder->active_statements) {
            if (stmt_holder && stmt_holder->stmt) {
                sqlite3_finalize(stmt_holder->stmt);
                stmt_holder->stmt = nullptr;
                stmt_holder->closed = true;
            }
        }
        holder->active_statements.clear();
        if (holder->db) {
            sqlite3_close_v2(holder->db);
            holder->db = nullptr;
        }
    }
    delete holder;
}

bool unwrap_db(napi_env env, napi_callback_info info, size_t expected_min_args, DatabaseHolder** holder, napi_value* self_out, std::vector<napi_value>* args) {
    size_t argc = 0;
    napi_value self = nullptr;
    napi_get_cb_info(env, info, &argc, nullptr, &self, nullptr);
    args->resize(argc);
    if (argc > 0) {
        napi_get_cb_info(env, info, &argc, args->data(), &self, nullptr);
    }
    if (argc < expected_min_args) {
        napi_throw_type_error(env, nullptr, "Insufficient arguments");
        return false;
    }

    DatabaseHolder* raw = nullptr;
    if (napi_unwrap(env, self, reinterpret_cast<void**>(&raw)) != napi_ok || !raw) {
        napi_throw_error(env, nullptr, "Invalid SQLite database handle");
        return false;
    }
    if (raw->closed || !raw->db) {
        napi_throw_error(env, nullptr, "Database connection is closed");
        return false;
    }
    *holder = raw;
    if (self_out) *self_out = self;
    return true;
}

napi_value db_prepare(napi_env env, napi_callback_info info) {
    DatabaseHolder* db_holder = nullptr;
    napi_value js_db = nullptr;
    std::vector<napi_value> args;
    if (!unwrap_db(env, info, 1, &db_holder, &js_db, &args)) return nullptr;

    bool ok = false;
    const std::string sql = get_utf8_string(env, args[0], &ok);
    if (!ok) {
        napi_throw_type_error(env, nullptr, "SQL query must be a string");
        return nullptr;
    }

    sqlite3_stmt* stmt = nullptr;
    const char* tail = nullptr;
    const int rc = sqlite3_prepare_v2(db_holder->db, sql.c_str(), static_cast<int>(sql.size()), &stmt, &tail);
    if (rc != SQLITE_OK) {
        if (stmt) sqlite3_finalize(stmt);
        return throw_sqlite_error(env, db_holder->db, "sqlite3_prepare_v2 failed");
    }
    if (!stmt) {
        napi_throw_error(env, "ERR_SQLITE", "SQL string contained no executable statement");
        return nullptr;
    }

    auto* holder = new StatementHolder();
    holder->db_holder = db_holder;
    holder->stmt = stmt;
    napi_create_reference(env, js_db, 1, &holder->db_js_ref);
    db_holder->active_statements.insert(holder);

    napi_value js_stmt = nullptr;
    napi_create_object(env, &js_stmt);
    napi_wrap(env, js_stmt, holder, finalize_statement, nullptr, nullptr);

    napi_property_descriptor methods[] = {
        {"get", nullptr, stmt_get, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"all", nullptr, stmt_all, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"run", nullptr, stmt_run, nullptr, nullptr, nullptr, napi_default_method, nullptr},
    };
    napi_define_properties(env, js_stmt, sizeof(methods) / sizeof(methods[0]), methods);
    return js_stmt;
}

napi_value db_exec(napi_env env, napi_callback_info info) {
    DatabaseHolder* db_holder = nullptr;
    std::vector<napi_value> args;
    if (!unwrap_db(env, info, 1, &db_holder, nullptr, &args)) return nullptr;

    bool ok = false;
    const std::string sql = get_utf8_string(env, args[0], &ok);
    if (!ok) {
        napi_throw_type_error(env, nullptr, "SQL string must be a string");
        return nullptr;
    }

    char* err_msg = nullptr;
    const int rc = sqlite3_exec(db_holder->db, sql.c_str(), nullptr, nullptr, &err_msg);
    if (rc != SQLITE_OK) {
        std::string msg = err_msg ? err_msg : sqlite3_errmsg(db_holder->db);
        if (err_msg) sqlite3_free(err_msg);
        napi_throw_error(env, "ERR_SQLITE", msg.c_str());
        return nullptr;
    }

    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value db_pragma(napi_env env, napi_callback_info info) {
    DatabaseHolder* db_holder = nullptr;
    std::vector<napi_value> args;
    if (!unwrap_db(env, info, 1, &db_holder, nullptr, &args)) return nullptr;

    bool ok = false;
    const std::string pragma = get_utf8_string(env, args[0], &ok);
    if (!ok) {
        napi_throw_type_error(env, nullptr, "PRAGMA expression must be a string");
        return nullptr;
    }

    const std::string sql = "PRAGMA " + pragma;
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(db_holder->db, sql.c_str(), static_cast<int>(sql.size()), &stmt, nullptr) != SQLITE_OK) {
        if (stmt) sqlite3_finalize(stmt);
        return throw_sqlite_error(env, db_holder->db, "PRAGMA prepare failed");
    }

    napi_value rows = nullptr;
    napi_create_array(env, &rows);
    if (!stmt) return rows;

    uint32_t idx = 0;
    const int col_count = sqlite3_column_count(stmt);
    while (true) {
        const int rc = sqlite3_step(stmt);
        if (rc == SQLITE_ROW) {
            if (col_count > 0) {
                napi_set_element(env, rows, idx++, row_to_js_object(env, stmt));
            }
            continue;
        }
        if (rc == SQLITE_DONE) break;
        sqlite3_finalize(stmt);
        return throw_sqlite_error(env, db_holder->db, "PRAGMA step failed");
    }
    sqlite3_finalize(stmt);
    return rows;
}

napi_value db_close(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    napi_value self = nullptr;
    napi_get_cb_info(env, info, &argc, nullptr, &self, nullptr);

    DatabaseHolder* holder = nullptr;
    if (napi_unwrap(env, self, reinterpret_cast<void**>(&holder)) != napi_ok || !holder) {
        napi_throw_error(env, nullptr, "Invalid SQLite database handle");
        return nullptr;
    }

    if (!holder->closed) {
        holder->closed = true;
        for (StatementHolder* stmt_holder : holder->active_statements) {
            if (stmt_holder && stmt_holder->stmt) {
                sqlite3_finalize(stmt_holder->stmt);
                stmt_holder->stmt = nullptr;
                stmt_holder->closed = true;
            }
        }
        holder->active_statements.clear();
        if (holder->db) {
            sqlite3_close_v2(holder->db);
            holder->db = nullptr;
        }
    }

    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value open_database(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1]{};
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 1) {
        napi_throw_type_error(env, nullptr, "Database path is required");
        return nullptr;
    }

    bool ok = false;
    const std::string db_path = get_utf8_string(env, args[0], &ok);
    if (!ok || db_path.empty()) {
        napi_throw_type_error(env, nullptr, "Database path must be a non-empty string");
        return nullptr;
    }

    sqlite3* db = nullptr;
    const int flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX;
    const int rc = sqlite3_open_v2(db_path.c_str(), &db, flags, nullptr);
    if (rc != SQLITE_OK) {
        std::string msg = db ? sqlite3_errmsg(db) : "Failed to open SQLite database";
        if (db) sqlite3_close_v2(db);
        napi_throw_error(env, "ERR_SQLITE_OPEN", msg.c_str());
        return nullptr;
    }

    auto* holder = new DatabaseHolder();
    holder->db = db;

    napi_value js_db = nullptr;
    napi_create_object(env, &js_db);
    napi_wrap(env, js_db, holder, finalize_database, nullptr, nullptr);

    napi_property_descriptor methods[] = {
        {"prepare", nullptr, db_prepare, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"exec", nullptr, db_exec, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"pragma", nullptr, db_pragma, nullptr, nullptr, nullptr, napi_default_method, nullptr},
        {"close", nullptr, db_close, nullptr, nullptr, nullptr, napi_default_method, nullptr},
    };
    napi_define_properties(env, js_db, sizeof(methods) / sizeof(methods[0]), methods);
    return js_db;
}

}  // namespace

NAPI_MODULE_INIT() {
    napi_property_descriptor exports_desc[] = {
        {"openDatabase", nullptr, open_database, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(exports_desc) / sizeof(exports_desc[0]), exports_desc);
    return exports;
}
