//! Path validation guards shared by the SFTP operations (M2): every remote
//! path is normalized and traversal-checked exactly once, at the boundary.

pub mod path_validation;
