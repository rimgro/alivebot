#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-"$HOME/.buildozer/android/platform/android-sdk"}
tools=${BUILD_TOOLS:-$(find "$sdk/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)}
jar=${ANDROID_JAR:-"$sdk/platforms/android-35/android.jar"}
if [[ ! -f "$jar" && -z "${ANDROID_JAR:-}" ]]; then
    jar=$(find "$sdk/platforms" -name android.jar | sort -V | tail -1)
fi
key=${VOICE_KEYSTORE:-"$HOME/.android/alive-voice.jks"}
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
mkdir -p build "$out/classes" "$(dirname "$key")"
"$tools/aapt2" compile --dir android/res -o "$out/res.zip"
"$tools/aapt2" link -I "$jar" --manifest android/AndroidManifest.xml --java "$out/gen" -o "$out/app.apk" "$out/res.zip"
javac -encoding UTF-8 --release 8 -classpath "$jar" -d "$out/classes" android/*.java "$out/gen/dev/alive/voice/R.java"
java -cp "$tools/lib/d8.jar" com.android.tools.r8.D8 --lib "$jar" --min-api 26 --output "$out" "$out"/classes/dev/alive/voice/*.class
zip -qj "$out/app.apk" "$out/classes.dex"
"$tools/zipalign" -f 4 "$out/app.apk" "$out/aligned.apk"
export VOICE_KEY_PASS=${VOICE_KEY_PASS:-android}
if [[ ! -e "$key" ]]; then
    (umask 077
    keytool -genkeypair -keystore "$key" -alias alive -keyalg RSA -keysize 3072 \
        -validity 10000 -dname "CN=Alive Voice" -storepass:env VOICE_KEY_PASS -keypass:env VOICE_KEY_PASS)
fi
java -jar "$tools/lib/apksigner.jar" sign --ks "$key" --ks-pass env:VOICE_KEY_PASS --out build/SlavaCompanion.apk "$out/aligned.apk"
java -jar "$tools/lib/apksigner.jar" verify --verbose build/SlavaCompanion.apk
