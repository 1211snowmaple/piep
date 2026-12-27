//! 端末が、サーバーへの接続をローカルネットワークの許可が無いために止めたかを見分ける。
//!
//! Android 17 以降は、許可が無いと同じ回線の機器への通信を黙って捨てる。そのままではサーバーが
//! 止まっているときと同じ「返事が無い」になる。どのアドレスが当たるかは回線によって変わるので、
//! こちらで範囲を決めず、試しの接続を一つ作って OS に理由を聞く。

use super::*;

/// 返事がこれより遅いときだけ、止められていないかを聞く。ふだんの接続には何も足さない。
const PATIENCE: Duration = Duration::from_secs(1);

/// 接続先のアドレスのうち、どれだけを端末が止めたか。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
enum Blocked {
    No,
    /// 残りのアドレスでつながるかもしれない。
    Some,
    All,
}

/// `work` を行い、端末に止められていたら時間切れを待たずに `local_network` で返す。
pub(super) async fn explain<T>(
    base: &str,
    work: impl Future<Output = Result<T, ClientError>>,
) -> Result<T, ClientError> {
    explain_with(work, || blocked(base)).await
}

async fn explain_with<T, F: Future<Output = Blocked>>(
    work: impl Future<Output = Result<T, ClientError>>,
    blocked: impl Fn() -> F,
) -> Result<T, ClientError> {
    tokio::pin!(work);
    let watch = async {
        tokio::time::sleep(PATIENCE).await;
        if blocked().await != Blocked::All {
            std::future::pending::<()>().await;
        }
    };
    let result = tokio::select! {
        result = &mut work => result,
        () = watch => return Err(ClientError::local_network()),
    };
    match result {
        Err(error) if error.code == "offline" && blocked().await != Blocked::No => {
            Err(ClientError::local_network())
        }
        result => result,
    }
}

#[cfg(not(target_os = "android"))]
async fn blocked(_base: &str) -> Blocked {
    Blocked::No
}

#[cfg(target_os = "android")]
async fn blocked(base: &str) -> Blocked {
    os::blocked(base).await
}

#[cfg(target_os = "android")]
mod os {
    use super::Blocked;
    use std::io::ErrorKind;
    use std::net::{Ipv4Addr, SocketAddr};
    use std::os::fd::{AsRawFd, RawFd};
    use std::sync::OnceLock;
    use std::time::Duration;
    use tokio::net::{TcpSocket, UdpSocket};

    /// `multinetwork.h` の `ANDROID_NETWORK_BLOCKED_REASON_LNP`。
    const LOCAL_NETWORK_PROTECTION: i32 = 1;
    /// 理由は最初の一通を捨てたときに付く。相手の返事は待たない。
    const ASK_TIMES: u32 = 10;
    const ASK_INTERVAL: Duration = Duration::from_millis(30);
    const MAX_ADDRESSES: usize = 8;

    type Reason = unsafe extern "C" fn(libc::c_int) -> i32;

    /// API 37 で入った口。それより前の端末には無く、この許可も要らない。
    fn reason() -> Option<Reason> {
        static REASON: OnceLock<Option<Reason>> = OnceLock::new();
        *REASON.get_or_init(|| {
            // SAFETY: OS の公開ライブラリを開き、公開された名前を `multinetwork.h` の型で読む。閉じない。
            unsafe {
                let library = libc::dlopen(c"libandroid.so".as_ptr(), libc::RTLD_NOW);
                if library.is_null() {
                    return None;
                }
                let symbol = libc::dlsym(library, c"android_getnetworkblockedreason".as_ptr());
                (!symbol.is_null())
                    .then(|| std::mem::transmute::<*mut libc::c_void, Reason>(symbol))
            }
        })
    }

    pub(super) async fn blocked(base: &str) -> Blocked {
        let Some(reason) = reason() else {
            return Blocked::No;
        };
        let Some((host, port)) = url::Url::parse(base).ok().and_then(|url| {
            let host = url.host_str()?.trim_matches(['[', ']']).to_string();
            Some((host, url.port_or_known_default()?))
        }) else {
            return Blocked::No;
        };
        let addresses: Vec<_> = match tokio::net::lookup_host((host.as_str(), port)).await {
            Ok(found) => found.take(MAX_ADDRESSES).collect(),
            // `.local` の名前は、許可が無いと調べることも止められる。
            Err(_) if host.trim_end_matches('.').ends_with(".local") => {
                return if name_lookup_blocked().await {
                    Blocked::All
                } else {
                    Blocked::No
                };
            }
            Err(_) => return Blocked::No,
        };
        let mut stopped = 0;
        for address in &addresses {
            if connection_blocked(*address, reason).await {
                stopped += 1;
            }
        }
        match stopped {
            0 => Blocked::No,
            count if count == addresses.len() => Blocked::All,
            _ => Blocked::Some,
        }
    }

    async fn connection_blocked(address: SocketAddr, reason: Reason) -> bool {
        let socket = if address.is_ipv4() {
            TcpSocket::new_v4()
        } else {
            TcpSocket::new_v6()
        };
        let Ok(socket) = socket else {
            return false;
        };
        let descriptor: RawFd = socket.as_raw_fd();
        let connecting = socket.connect(address);
        tokio::pin!(connecting);
        for _ in 0..ASK_TIMES {
            match tokio::time::timeout(ASK_INTERVAL, &mut connecting).await {
                Ok(Ok(_)) => return false,
                Ok(Err(error)) => return error.kind() == ErrorKind::PermissionDenied,
                // SAFETY: `connecting` がソケットを持ったままなので、番号はまだ開いている。
                Err(_) if unsafe { reason(descriptor) } == LOCAL_NETWORK_PROTECTION => return true,
                Err(_) => {}
            }
        }
        false
    }

    /// UDP は捨てる代わりに EPERM で断られる。中身の無い問い合わせを、名前を調べる宛先へ送って確かめる。
    async fn name_lookup_blocked() -> bool {
        const EMPTY_QUERY: [u8; 12] = [0; 12];
        let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await else {
            return false;
        };
        let sent = socket.send_to(&EMPTY_QUERY, (Ipv4Addr::new(224, 0, 0, 251), 5353));
        matches!(sent.await, Err(error) if error.kind() == ErrorKind::PermissionDenied)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn run<T>(work: impl Future<Output = T>) -> T {
        tauri::async_runtime::block_on(work)
    }

    #[test]
    fn a_silent_connection_the_device_stopped_ends_before_the_timeout() {
        let result = run(explain_with(
            std::future::pending::<Result<(), ClientError>>(),
            || async { Blocked::All },
        ));
        assert_eq!(result.unwrap_err().code, "local_network");
    }

    #[test]
    fn a_slow_answer_is_kept_while_another_address_may_still_work() {
        for state in [Blocked::No, Blocked::Some] {
            let slow = async {
                tokio::time::sleep(PATIENCE + Duration::from_millis(100)).await;
                Ok(7)
            };
            assert_eq!(run(explain_with(slow, || async { state })).unwrap(), 7);
        }
    }

    #[test]
    fn only_an_unreachable_server_is_explained_by_the_permission() {
        for (error, state, code) in [
            (ClientError::offline(), Blocked::All, "local_network"),
            (ClientError::offline(), Blocked::Some, "local_network"),
            (ClientError::offline(), Blocked::No, "offline"),
            (ClientError::revoked(), Blocked::All, "revoked"),
        ] {
            let failed = async { Err::<(), _>(error) };
            let result = run(explain_with(failed, || async { state }));
            assert_eq!(result.unwrap_err().code, code);
        }
    }

    #[test]
    fn a_quick_answer_does_not_ask_the_device() {
        let asked = Cell::new(false);
        let result = run(explain_with(async { Ok(1) }, || async {
            asked.set(true);
            Blocked::All
        }));
        assert_eq!((result.unwrap(), asked.get()), (1, false));
    }
}
