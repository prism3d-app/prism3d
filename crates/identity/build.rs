fn main() {
    // SQLx embeds the broker schema. Rebuild when adding a migration file.
    println!("cargo:rerun-if-changed=broker-migrations");
}
