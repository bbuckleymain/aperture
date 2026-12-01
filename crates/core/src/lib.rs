//! Aperture core: everything that is not UI.
//!
//! Kept free of GUI crates so it builds and tests anywhere, and so the
//! standalone `aperture-relay` binary can reuse the Watch Together relay.

pub mod downloads;
pub mod http;
pub mod mpv;
pub mod relay;
pub mod store;
pub mod sys;
pub mod update;
