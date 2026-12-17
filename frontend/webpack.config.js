import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import HtmlWebpackPlugin from 'html-webpack-plugin';
import MiniCssExtractPlugin from 'mini-css-extract-plugin';
import webpack from 'webpack';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class InlineCssMinifyPlugin {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('InlineCssMinifyPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        {
          name: 'InlineCssMinifyPlugin',
          stage: webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE,
        },
        (assets) => {
          for (const [name, asset] of Object.entries(assets)) {
            if (!name.endsWith('.css')) continue;
            const raw = asset.source().toString();
            const minified = raw
              .replace(/\/\*[\s\S]*?\*\//g, '')
              .replace(/\s+/g, ' ')
              .replace(/\s*([{}:;,>+~])\s*/g, '$1')
              .replace(/;}/g, '}')
              .trim();
            compilation.updateAsset(name, new webpack.sources.RawSource(minified));
          }
        }
      );
    });
  }
}

class CopyPublicPlugin {
  apply(compiler) {
    compiler.hooks.afterEmit.tap('CopyPublicPlugin', () => {
      const publicDir = path.join(__dirname, 'public');
      const outDir = path.join(__dirname, 'dist');
      if (fs.existsSync(publicDir)) {
        fs.cpSync(publicDir, outDir, { recursive: true });
      }
    });
  }
}

export default (_env, argv) => {
  const isProd = argv.mode === 'production';

  return {
    entry: path.join(__dirname, 'src', 'main.jsx'),
    output: {
      path: path.join(__dirname, 'dist'),
      filename: isProd ? 'assets/app.[contenthash:8].js' : 'assets/app.js',
      publicPath: '/',
      clean: true,
    },
    resolve: {
      extensions: ['.js', '.jsx'],
    },
    module: {
      rules: [
        {
          test: /\.jsx?$/,
          exclude: /node_modules/,
          use: {
            loader: 'babel-loader',
            options: {
              presets: [['@babel/preset-react', { runtime: 'automatic' }]],
            },
          },
        },
        {
          test: /\.css$/,
          use: [MiniCssExtractPlugin.loader, 'css-loader'],
        },
      ],
    },
    plugins: [
      new MiniCssExtractPlugin({
        filename: isProd ? 'assets/app.[contenthash:8].css' : 'assets/app.css',
      }),
      new HtmlWebpackPlugin({
        template: path.join(__dirname, 'index.html'),
      }),
      new webpack.DefinePlugin({
        'import.meta.env.VITE_API_URL': JSON.stringify(process.env.VITE_API_URL || ''),
        'import.meta.env.VITE_SOCKET_URL': JSON.stringify(process.env.VITE_SOCKET_URL || ''),
      }),
      ...(isProd ? [new InlineCssMinifyPlugin()] : []),
      new CopyPublicPlugin(),
    ],
    optimization: isProd
      ? {
          splitChunks: {
            chunks: 'all',
            cacheGroups: {
              reactVendor: {
                test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
                name: 'vendor-react',
                chunks: 'all',
                priority: 30,
              },
              socketVendor: {
                test: /[\\/]node_modules[\\/]socket\.io-client[\\/]/,
                name: 'vendor-socket',
                chunks: 'all',
                priority: 20,
              },
              defaultVendors: {
                test: /[\\/]node_modules[\\/]/,
                name: 'vendor-libs',
                chunks: 'all',
                priority: 10,
                reuseExistingChunk: true,
              },
            },
          },
          runtimeChunk: 'single',
        }
      : undefined,
    devtool: isProd ? false : 'source-map',
  };
};
