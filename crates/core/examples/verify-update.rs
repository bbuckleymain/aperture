//! Check a release file against its signature with the same code the app uses.
//!   cargo run -p aperture-core --example verify-update -- <file> <tag> <asset-name> <file.sig>
//! Exits 0 and prints OK when the app would accept it.
use ring::digest;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [file, tag, name, sig] = args.as_slice() else {
        eprintln!("usage: verify-update <file> <tag> <asset-name> <file.sig>");
        std::process::exit(2);
    };
    let bytes = std::fs::read(file).expect("can't read the file");
    let sha: String = digest::digest(&digest::SHA256, &bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let sig = std::fs::read_to_string(sig).expect("can't read the signature");
    let key: Vec<u8> = (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&aperture_core::update::PUBLIC_KEY_HEX[i..i + 2], 16).unwrap())
        .collect();
    if aperture_core::update::verify(&key, tag, name, &sha, &sig) {
        println!("OK  {name}  sha256 {sha}");
    } else {
        println!("FAILED  {name}: the signature does not match");
        std::process::exit(1);
    }
}
