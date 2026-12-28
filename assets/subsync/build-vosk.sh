#!/bin/sh
# Vosk 0.3.50 has no Linux wheels. Build its native library with the matching Kaldi fork.
set -eu
jobs=${VOSK_BUILD_JOBS:-4}
work=$(mktemp -d)
cd "$work"
source_archive() {
    curl -fsSL --retry 3 --retry-all-errors "https://codeload.github.com/${4:-alphacep}/$1/tar.gz/$2" -o "$1.tar.gz"
    echo "$3  $1.tar.gz" | sha256sum -c -
    mkdir "$1"
    tar -xf "$1.tar.gz" --strip-components=1 -C "$1"
}

source_archive vosk-api a7bf6a51e299152a8fb496b928a21eb79a1d7bea 3b75f89eebd1e28635a338d54f21fb853ef561c3a1f37a05c672a29f022eede6
source_archive openfst 7dfd808194105162f20084bb4d8e4ee4b65266d5 a7bac90acb9a12fdfe50c240c9bb730a7bcb5c3b3ac32017c4d27177b059680a
source_archive kaldi 2b69aed630e26fb2c700bba8c45f3bd012371c5c fc025cae7246b780ba7ba85deeff0386ec272d901185058c0b5e614543d5676c

source_archive clapack f4e1647de96343fb20eea08a9d4f0e0d04c31c51 45a337a2df781b11c4605e92e91915ea065d6c88ab239196d03dc1ed91b5a169
source_archive OpenBLAS 0b678b19dc03f2a999d6e038814c4c50b9640a4e 6e8c2b26954d7ee1b8afc3d58657a2fcad1cf45176690ddfd8c71844dafeeeae OpenMathLib

cd "$work/openfst"
# GCC 14 rejects assigning the copied raw pointer to unique_ptr.
sed -i -E 's/^    ([io]symbols_) = (impl\..*Copy\(\) : nullptr);/    \1.reset(\2);/' src/include/fst/fst.h
sed -i "s/selector_(table.s_)/selector_(table.selector_)/" src/include/fst/bi-table.h
autoreconf -fi
CXXFLAGS="-O2 -g0" ./configure --prefix="$work/fst" --enable-static --disable-shared --enable-ngram-fsts --with-pic --disable-bin
make -j"$jobs"
make install

cd "$work"
case "$(uname -m)" in
    x86_64) target=NEHALEM ;;
    aarch64) target=ARMV8 ;;
    *) exit 1 ;;
esac
blas="$work/kaldi/tools/OpenBLAS/install"
cmake -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -S clapack -B clap-build -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_C_FLAGS="-std=gnu11 -O2 -fcommon"
cmake --build clap-build --parallel "$jobs" --target lapack
build_blas() {
    make -C OpenBLAS CC='gcc -std=gnu11 -Wno-error=implicit-function-declaration' ONLY_CBLAS=1 TARGET="$target" USE_LOCKING=1 USE_THREAD=0 NUM_THREADS=1 "$@"
}
build_blas -j"$jobs" libs
build_blas shared
build_blas PREFIX="$blas" install
cp OpenBLAS/lapack-netlib/LAPACKE/include/*.h "$blas/include/"
find clap-build -name '*.a' -exec cp -t "$blas/lib/" {} +

cd "$work/kaldi/src"
./configure --mathlib=OPENBLAS_CLAPACK --fst-root="$work/fst" --fst-version=1.8.0 --static-fst --use-cuda=no
# Kaldi assumes Linux has glibc's execinfo.h. musl has no backtrace API.
sed -i -e 's/-g$/-g0/' -e 's/-DHAVE_EXECINFO_H=1//g' kaldi.mk
make -j"$jobs" EXTRA_CXXFLAGS="-fPIC" online2 rnnlm

cd "$work/vosk-api/src"
make -j"$jobs" KALDI_ROOT="$work/kaldi" OPENFST_ROOT="$work/fst" OPENBLAS_ROOT="$blas" \
    EXTRA_CFLAGS="-O2 -g0" EXTRA_LDFLAGS="-Wl,-z,defs -pthread -ldl"
install -D libvosk.so /opt/speech/lib/libvosk.so
install -Dm644 vosk_api.h /opt/speech/include/vosk_api.h
install -Dm644 "$work/OpenBLAS/LICENSE" /opt/engine-licenses/OpenBLAS.txt
for repo in vosk-api openfst kaldi clapack; do
    install -Dm644 "$work/$repo/COPYING" "/opt/engine-licenses/$repo.txt"
done
